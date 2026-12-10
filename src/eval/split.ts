import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadCases, saveCases, type EvalCase } from "./cases.ts";

const sha256 = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex");

/** Stable per-case bucket in [0,1): depends on the case id and the seed only, never on file order or on other cases. */
export function bucketOf(id: string, seed: string): number {
  const h = sha256(`${seed}:${id}`);
  return parseInt(h.slice(0, 8), 16) / 0x1_0000_0000;
}

export interface SplitResult {
  dev: EvalCase[];
  heldout: EvalCase[];
}

/**
 * Deterministic dev / held-out split. Within each repo the cases are ordered by their hash bucket and the first
 * `ceil(heldoutFraction * n)` go to held-out, so every repo contributes to both sets (needed for >=8 per repo in H).
 */
export function splitCases(cases: EvalCase[], opts: { heldoutFraction: number; seed: string }): SplitResult {
  const byRepo = new Map<string, EvalCase[]>();
  for (const c of cases) (byRepo.get(c.repoName) ?? byRepo.set(c.repoName, []).get(c.repoName)!).push(c);
  const dev: EvalCase[] = [];
  const heldout: EvalCase[] = [];
  for (const [, list] of [...byRepo].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ordered = [...list].sort((a, b) => bucketOf(a.id, opts.seed) - bucketOf(b.id, opts.seed) || a.id.localeCompare(b.id));
    const nH = list.length <= 1 ? 0 : Math.min(list.length - 1, Math.ceil(opts.heldoutFraction * list.length));
    heldout.push(...ordered.slice(0, nH));
    dev.push(...ordered.slice(nH));
  }
  return { dev, heldout };
}

export interface FrozenInfo {
  file: string;
  hashFile: string;
  sha256: string;
  cases: number;
}

/** Write the held-out set once, with a `.sha256` sidecar. Refuses to overwrite an existing frozen file. */
export function freezeHeldout(file: string, cases: EvalCase[]): FrozenInfo {
  const hashFile = `${file}.sha256`;
  if (fs.existsSync(file) || fs.existsSync(hashFile)) throw new Error(`${file} is already frozen; the held-out set is written once and never edited`);
  saveCases(file, cases);
  const digest = sha256(fs.readFileSync(file));
  fs.writeFileSync(hashFile, `${digest}  ${path.basename(file)}\n`);
  return { file, hashFile, sha256: digest, cases: cases.length };
}

/** True if the file's bytes still match its recorded hash. Throws when there is no sidecar. */
export function verifyFrozen(file: string): { ok: boolean; expected: string; actual: string } {
  const hashFile = `${file}.sha256`;
  if (!fs.existsSync(hashFile)) throw new Error(`no hash sidecar for ${file}`);
  const expected = fs.readFileSync(hashFile, "utf8").trim().split(/\s+/)[0]!;
  const actual = sha256(fs.readFileSync(file));
  return { ok: expected === actual, expected, actual };
}

/**
 * Loader for eval runs. A frozen held-out file (one with a `.sha256` sidecar, or named *heldout*) is refused unless
 * `allowHeldout` (the single M12 trial) is set, and a tampered one is refused even then.
 */
export function loadCasesGuarded(files: string[], opts: { allowHeldout?: boolean } = {}): EvalCase[] {
  for (const f of files) {
    const frozen = fs.existsSync(`${f}.sha256`) || /heldout/i.test(path.basename(f));
    if (!frozen) continue;
    if (!opts.allowHeldout) throw new Error(`${f} is the frozen held-out set: it is touched only by the final acceptance trial (--final). Use the dev set for everything else.`);
    if (!fs.existsSync(`${f}.sha256`)) throw new Error(`${f} looks like a held-out set but has no .sha256 sidecar`);
    const v = verifyFrozen(f);
    if (!v.ok) throw new Error(`${f} was modified after freezing (expected ${v.expected.slice(0, 12)}, got ${v.actual.slice(0, 12)})`);
  }
  return loadCases(...files);
}
