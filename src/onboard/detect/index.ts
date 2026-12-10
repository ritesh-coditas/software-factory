import { listCommittedFiles, readCommitted } from "../../eval/gitutil.ts";
import { detectGo } from "./go.ts";
import { makeTargets } from "./make.ts";
import { detectNode } from "./node.ts";
import { detectPython } from "./python.ts";
import { detectRust } from "./rust.ts";
import type { Ctx, Detected, DetectedStack } from "./types.ts";

export type { DetectedStack, PackageManager } from "./types.ts";

/**
 * Detect stack and commands from the files committed at `ref` (never the working tree).
 * Composes `detectTestCommands` (eval) for framework/targeted templates and adds build/typecheck/lint/setup.
 */
export function detectStack(repo: string, ref: string, files: string[] = listCommittedFiles(repo, ref)): DetectedStack {
  const ctx: Ctx = {
    repo,
    ref,
    files,
    root: new Set(files.filter((f) => !f.includes("/"))),
    read: (f) => readCommitted(repo, ref, f),
  };
  const found = [detectNode(ctx), detectPython(ctx), detectGo(ctx), detectRust(ctx)].filter((d): d is Detected => d !== undefined);
  const make = makeTargets(ctx);
  const primary = found[0];
  const extraStacks = found.slice(1).map((d) => d.stack);

  if (!primary) {
    if (Object.keys(make).length > 0) return { stack: "generic/make", ...make, notes: [], extraStacks };
    const nested = files.filter((f) => /\/(package\.json|go\.mod|Cargo\.toml|pyproject\.toml)$/.test(f) && !/(^|\/)(node_modules|vendor)\//.test(f));
    const notes = nested.length > 0 ? [`stack manifests exist only in subdirectories (monorepo?): ${nested.slice(0, 5).join(", ")}; root-level detection does not cover them, configure commands manually`] : [];
    return { stack: "unknown", notes, extraStacks };
  }

  const result: DetectedStack = { ...primary, extraStacks };
  for (const k of ["build", "typecheck", "lint", "test"] as const) {
    const m = make[k];
    if (!result[k] && m) {
      result[k] = m;
      result.notes.push(`${k} command taken from the Makefile target (${m})`);
    }
  }
  return result;
}
