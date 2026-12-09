import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const HiddenTestSchema = z.object({ path: z.string(), status: z.enum(["A", "M"]) });

export const EvalCaseSchema = z.object({
  id: z.string(),
  repoName: z.string(),
  /** Absolute path of the local source repo the case was mined from. */
  repoPath: z.string(),
  baseSha: z.string(),
  fixSha: z.string(),
  /** Original commit subject (kept for humans; `ticket` is what the worker sees). */
  subject: z.string(),
  /** The "ticket": cleaned commit message. There is no real tracker history, so this is a proxy. */
  ticket: z.string(),
  /** Source files the real fix touched (NOT shown to the worker; shapes the whitelist). */
  srcFiles: z.array(z.string()),
  srcLines: z.number().int(),
  /** Test files added/modified by the fix commit. Withheld from the worker, applied after the run. */
  hiddenTests: z.array(HiddenTestSchema).min(1),
  /** Subset of hiddenTests passed to the targeted test command. */
  runnableTests: z.array(z.string()).min(1),
  /** Command template; `{files}` is replaced by runnableTests. */
  testCmd: z.string(),
  /** Whole-suite command (regression check). Only enforced when fullOkAtFix. */
  fullCmd: z.string().optional(),
  fullOkAtFix: z.boolean().default(false),
  setupCmd: z.string().optional(),
  linkDeps: z.boolean().default(false),
  whitelist: z.array(z.string()).min(1),
  protectedFiles: z.array(z.string()),
  validation: z.object({
    baseFailed: z.boolean(),
    fixPassed: z.boolean(),
    baseTail: z.string(),
  }),
  collectedAt: z.string(),
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export function saveCases(file: string, cases: EvalCase[]): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, cases.map((c) => JSON.stringify(c)).join("\n") + (cases.length ? "\n" : ""));
}

export function loadCases(...files: string[]): EvalCase[] {
  const out: EvalCase[] = [];
  for (const f of files) {
    const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
    lines.forEach((l, i) => {
      try {
        out.push(EvalCaseSchema.parse(JSON.parse(l)));
      } catch (e) {
        throw new Error(`${f}:${i + 1}: invalid case: ${e instanceof Error ? e.message : e}`);
      }
    });
  }
  const seen = new Set<string>();
  for (const c of out) {
    if (seen.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
    seen.add(c.id);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* classification helpers                                              */
/* ------------------------------------------------------------------ */

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|vue|svelte|scala|ex|exs)$/i;

export const isCodeFile = (p: string) => CODE_EXT.test(p);

/** Heuristic: is this path part of a test suite (test files, helpers, fixtures)? */
export function isTestPath(p: string): boolean {
  const f = p.replace(/\\/g, "/");
  return (
    /(^|\/)(tests?|__tests__|spec|specs|__mocks__|testdata|fixtures?)\//i.test(f) ||
    /\.(test|spec)\.[a-z0-9]+$/i.test(f) ||
    /(^|\/)test_[^/]*\.py$/i.test(f) ||
    /_test\.(go|py|rb|exs?)$/i.test(f) ||
    /(Test|Tests|IT)\.(java|kt|cs|scala)$/.test(f) ||
    /_spec\.rb$/i.test(f)
  );
}

export const isDocPath = (p: string) => /\.(md|mdx|txt|rst|adoc)$/i.test(p) || /(^|\/)(LICENSE|CHANGELOG|NOTICE)[^/]*$/i.test(p) || /^docs?\//i.test(p);

const MANIFESTS = /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|pom\.xml|build\.gradle(\.kts)?|Gemfile(\.lock)?|composer\.(json|lock))$/;
export const isManifest = (p: string) => MANIFESTS.test(p);

/** Globs the worker may never modify in the eval (existing tests, lockfiles). */
export const EVAL_PROTECTED = [
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/spec/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/test_*.py",
  "**/*_test.*",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
];

const FIX_WORDS = /\b(fix(?:e[sd])?|bug|bugfix|issue|regression|crash(?:es)?|error|wrong|incorrect(?:ly)?|broken|fail(?:s|ed|ing|ure)?|off[- ]by[- ]one|leak|overflow|handle[sd]?|prevent|avoid|should(?:n't| not)?|doesn'?t|does not|never|always|null|undefined|missing)\b/i;
export const looksLikeFix = (text: string) => FIX_WORDS.test(text);

/**
 * Turn a commit message into ticket text: drop trailers, PR numbers, shas and issue-closing lines.
 * Deliberately conservative — real tickets would be richer; this is a proxy (documented limitation).
 */
export function cleanTicket(subject: string, body: string): string {
  const drop = /^(signed-off-by|co-authored-by|reviewed-by|reviewed-on|change-id|acked-by|tested-by|cc|fixes|closes|resolves|refs?|see)\b.*$/i;
  const lines = body.split("\n").filter((l) => !drop.test(l.trim()));
  const scrub = (s: string) => s.replace(/\(#\d+\)/g, "").replace(/\b[0-9a-f]{7,40}\b/g, "").replace(/[ \t]+$/gm, "").replace(/ {2,}/g, " ");
  const text = `${scrub(subject).trim()}\n\n${scrub(lines.join("\n")).trim()}`.trim();
  return text.replace(/\n{3,}/g, "\n\n");
}

export const MIN_TICKET_CHARS = 15;
