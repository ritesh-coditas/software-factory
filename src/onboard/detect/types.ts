export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface DetectedStack {
  /** e.g. `node/vitest`, `python/pytest`, `go`, `rust`, `generic/make`, `unknown`. */
  stack: string;
  packageManager?: PackageManager;
  /** Dependency install command (only when the project actually has dependencies to install). */
  setupCmd?: string;
  build?: string;
  typecheck?: string;
  lint?: string;
  /** Whole-suite test command. */
  test?: string;
  /** Targeted test template; contains `{files}` when the runner can take file arguments. */
  testTargeted?: string;
  /** Honest detection caveats (surfaced as onboarding warnings). */
  notes: string[];
  /** Other stacks that were also detected at the repo root (only the first is used). */
  extraStacks: string[];
}

export type Detected = Omit<DetectedStack, "extraStacks">;

/** What every stack detector sees: committed files at `ref` (never the working tree). */
export interface Ctx {
  repo: string;
  ref: string;
  /** All committed file paths (forward slashes). */
  files: string[];
  /** Root-level file names only. */
  root: Set<string>;
  read: (file: string) => string | undefined;
}

export const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
