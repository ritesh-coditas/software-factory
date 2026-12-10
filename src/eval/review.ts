import { git, readCommitted } from "./gitutil.ts";
import type { EvalCase } from "./cases.ts";

/**
 * Sufficiency screen for mined cases (a deterministic aid for the manual ~2 min/case review; it does not replace it).
 * Question it answers: does the ticket give a solver enough to satisfy the withheld tests? The usual failure is a hidden
 * test that imports or calls a NAME the ticket never mentions and the base code does not have yet.
 * Reads git only; runs no repo code.
 */

const STOP = new Set(
  (
    "test tests describe it expect assert equal strictEqual deepEqual deepStrictEqual throws rejects require import from export default const let var function class return async await " +
    "true false null undefined this that with when then should each before after beforeEach afterEach node strict console log error new typeof instanceof " +
    "pytest self def print assertEqual assertTrue assertFalse unittest raises mock fixture parametrize len range list dict string number object array " +
    "String Number Object Array Promise Error Math JSON Date Map Set RegExp Boolean Symbol toBe toEqual toThrow toBeTruthy toBeFalsy toBeNull toBeDefined toContain " +
    "package module path file utf8 result results value values input output name names data item items index key keys text expected actual"
  ).split(/\s+/),
);

export interface ScreenFinding {
  caseId: string;
  /** Names used by the hidden tests that are in neither the ticket nor the base tree. */
  unstatedNames: string[];
  testFiles: string[];
  ticketChars: number;
  verdict: "ok" | "review";
  reason: string;
}

/** String contents are test titles and data, not API names: blank them before looking for identifiers. */
const stripStrings = (text: string) => text.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');

function identifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of stripStrings(text).matchAll(/[A-Za-z_][A-Za-z0-9_]{3,}/g)) out.add(m[0]);
  return out;
}

function declaredIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(?:const|let|var|function|class|def)\s+([A-Za-z_][A-Za-z0-9_]*)/g)) out.add(m[1]!);
  for (const m of text.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=/g)) for (const n of m[1]!.split(",")) out.add(n.split(":").pop()!.trim());
  return out;
}

function inBase(repo: string, baseSha: string, name: string): boolean {
  try {
    git(repo, ["grep", "-q", "-F", "-w", "--", name, baseSha]);
    return true;
  } catch {
    return false; // git grep exits 1 on no match
  }
}

export function screenCase(c: EvalCase, opts: { maxNames?: number; tolerate?: number } = {}): ScreenFinding {
  const maxNames = opts.maxNames ?? 150;
  const tolerate = opts.tolerate ?? 0;
  const ticket = c.ticket.toLowerCase();
  const names = new Set<string>();
  const declared = new Set<string>();
  const files: string[] = [];
  for (const t of c.hiddenTests) {
    const body = readCommitted(c.repoPath, c.fixSha, t.path);
    if (body === undefined) continue;
    files.push(t.path);
    for (const n of identifiers(body)) names.add(n);
    for (const d of declaredIn(body)) declared.add(d);
  }
  const candidates = [...names].filter((n) => !STOP.has(n) && !declared.has(n) && !ticket.includes(n.toLowerCase())).slice(0, maxNames);
  const unstated = candidates.filter((n) => !inBase(c.repoPath, c.baseSha, n));
  const verdict: ScreenFinding["verdict"] = unstated.length > tolerate ? "review" : "ok";
  return {
    caseId: c.id,
    unstatedNames: unstated,
    testFiles: files,
    ticketChars: c.ticket.length,
    verdict,
    reason: verdict === "ok" ? "hidden tests use no name that is missing from both the ticket and the base tree" : `${unstated.length} name(s) the tests use appear in neither the ticket nor the base code: a solver would have to guess them`,
  };
}

export function renderScreenSheet(cases: EvalCase[], findings: ScreenFinding[]): string {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const L = ["# Case sufficiency screen", "", "Automatic first pass; a human still reads every `review` case and decides keep / drop. Never drop a case because a model failed it.", "", "| case | verdict | unstated names | ticket chars |", "|---|---|---|---|"];
  for (const f of findings) L.push(`| ${f.caseId} | ${f.verdict} | ${f.unstatedNames.slice(0, 8).join(", ") || "-"}${f.unstatedNames.length > 8 ? ` (+${f.unstatedNames.length - 8})` : ""} | ${f.ticketChars} |`);
  L.push("");
  for (const f of findings.filter((x) => x.verdict === "review")) {
    const c = byId.get(f.caseId)!;
    L.push(`## ${f.caseId}`, "", `Subject: ${c.subject}`, "", "Ticket:", "", c.ticket.split("\n").map((l) => `> ${l}`).join("\n"), "", `Hidden tests: ${f.testFiles.join(", ")}`, `Why flagged: ${f.reason}`, `Names: ${f.unstatedNames.join(", ")}`, "");
  }
  const ok = findings.filter((f) => f.verdict === "ok").length;
  L.push(`Summary: ${ok} ok, ${findings.length - ok} need review, of ${findings.length}.`, "");
  return L.join("\n");
}
