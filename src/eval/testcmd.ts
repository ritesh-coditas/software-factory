import { listCommittedFiles, readCommitted } from "./gitutil.ts";

export interface TestCommands {
  stack: string;
  /** Template; `{files}` is replaced by the space-separated, quoted test file list. */
  targeted: string;
  full: string;
  note?: string;
}

export function renderTestCmd(template: string, files: string[]): string {
  const quoted = files.map((f) => (/[\s"'&|<>()^%!]/.test(f) ? `"${f.replace(/"/g, '\\"')}"` : f)).join(" ");
  return template.includes("{files}") ? template.replace("{files}", quoted) : template;
}

/**
 * Best-effort test-command detection from the committed files at `ref`.
 * Heuristic by design: always overridable with --test-cmd / --full-cmd. Returns undefined if the stack is unknown.
 */
export function detectTestCommands(repo: string, ref: string): TestCommands | undefined {
  const pkgText = readCommitted(repo, ref, "package.json");
  if (pkgText) {
    let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
    try {
      pkg = JSON.parse(pkgText);
    } catch {
      /* fall through to defaults */
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const script = pkg.scripts?.test ?? "";
    if ("vitest" in deps) return { stack: "node/vitest", targeted: "npx vitest run {files}", full: "npx vitest run" };
    if ("jest" in deps || /\bjest\b/.test(script)) return { stack: "node/jest", targeted: "npx jest {files}", full: "npx jest" };
    if (/\bnode\s+(--[\w-]+\s+)*--test\b/.test(script)) return { stack: "node/node:test", targeted: "node --test {files}", full: "npm test" };
    if ("mocha" in deps || /\bmocha\b/.test(script)) return { stack: "node/mocha", targeted: "npx mocha {files}", full: "npx mocha" };
    if (script) return { stack: "node/npm-test", targeted: "npm test -- {files}", full: "npm test", note: "targeted run assumes the test script forwards file args; override with --test-cmd if not" };
  }
  const files = listCommittedFiles(repo, ref);
  const has = (re: RegExp) => files.some((f) => re.test(f));
  if (has(/^(pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|requirements[^/]*\.txt)$/) || has(/(^|\/)test_[^/]*\.py$/)) {
    return { stack: "python/pytest", targeted: "python -m pytest -q {files}", full: "python -m pytest -q" };
  }
  if (has(/^go\.mod$/)) return { stack: "go", targeted: "go test ./...", full: "go test ./...", note: "go targeted run is the whole module" };
  if (has(/^Cargo\.toml$/)) return { stack: "rust", targeted: "cargo test", full: "cargo test", note: "cargo targeted run is the whole crate" };
  return undefined;
}
