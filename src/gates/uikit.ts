import fs from "node:fs";
import path from "node:path";
import { git } from "../eval/gitutil.ts";
import { describeViolations, parseAddedLines, scanUiKit, type UiScanFile, type UiViolation } from "../uikit/scan.ts";

export interface UiKitGateInput {
  cwd: string;
  baseRef: string;
  pkg: string;
  components?: readonly string[];
}
export interface UiKitGateResult {
  ok: boolean;
  violations: UiViolation[];
  detail: string;
  filesScanned: number;
}

const SCANNABLE = /\.(?:[mc]?[jt]sx?|css|scss|sass|less)$/;
const MAX_FILE_BYTES = 400_000;

/** Files the candidate changed vs `baseRef` (committed, staged, unstaged and untracked) with the lines it added. */
export function collectUiScanFiles(cwd: string, baseRef: string): UiScanFile[] {
  const { added, newFiles } = parseAddedLines(git(cwd, ["diff", "-U0", "--no-color", "--no-renames", "--diff-filter=AM", baseRef, "--"]));
  const files: UiScanFile[] = [];
  const read = (rel: string): string | undefined => {
    try {
      const abs = path.join(cwd, rel);
      return fs.statSync(abs).size > MAX_FILE_BYTES ? undefined : fs.readFileSync(abs, "utf8");
    } catch {
      return undefined;
    }
  };
  for (const [rel, lines] of added) {
    if (!SCANNABLE.test(rel)) continue;
    const content = read(rel);
    if (content !== undefined) files.push({ path: rel, content, added: lines, isNew: newFiles.has(rel) });
  }
  for (const rel of git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")) {
    if (!rel || !SCANNABLE.test(rel)) continue;
    const content = read(rel);
    if (content === undefined) continue;
    files.push({ path: rel, content, added: new Set(Array.from({ length: content.split("\n").length }, (_v, i) => i + 1)), isNew: true });
  }
  return files;
}

/** The `ui_kit` gate: UI the candidate ADDED must come only from the UI kit package. Pre-existing code is never blamed. */
export function checkUiKit(input: UiKitGateInput): UiKitGateResult {
  const files = collectUiScanFiles(input.cwd, input.baseRef);
  const violations = scanUiKit(files, { pkg: input.pkg, components: input.components });
  return { ok: violations.length === 0, violations, detail: describeViolations(violations), filesScanned: files.length };
}
