import { z } from "zod";
import type { ShellResult } from "../eval/gitutil.ts";
import type { GateResult } from "../schemas/index.ts";

export const GateKindSchema = z.enum(["command", "scope", "diff_size", "red_on_base"]);
export const GatePhaseSchema = z.enum(["task", "integration", "delivery"]);

/**
 * A named gate. `command` and `red_on_base` need `cmd`; `scope` and `diff_size` are pure checks fed from
 * `GateContext` (see run.ts) and ignore `cmd`.
 */
export const GateDefSchema = z
  .object({
    name: z.string().min(1),
    kind: GateKindSchema.default("command"),
    cmd: z.string().min(1).optional(),
    /** Directory (relative to the gate cwd, forward slashes, must stay inside it) to run `cmd` in: a monorepo package root. */
    cwd: z.string().min(1).optional(),
    phase: GatePhaseSchema,
    timeoutMs: z.number().int().positive().default(300_000),
    /** A failing required gate disqualifies a candidate (unless it was already broken on the base). */
    required: z.boolean().default(true),
  })
  .refine((g) => (g.kind !== "command" && g.kind !== "red_on_base") || !!g.cmd, {
    message: "command / red_on_base gates need a cmd",
    path: ["cmd"],
  });
export type GateDef = z.output<typeof GateDefSchema>;
export type GateDefInput = z.input<typeof GateDefSchema>;
export type GateKind = z.infer<typeof GateKindSchema>;
export type GatePhase = z.infer<typeof GatePhaseSchema>;

/** Parse + apply defaults. Throws ZodError on an invalid definition (config-time, not run-time). */
export function defineGate(input: GateDefInput): GateDef {
  return GateDefSchema.parse(input);
}

/** Status of a command on the untouched base, as recorded by onboarding (matches CommandCfg.baseline). */
export type BaselineStatus = "pass" | "fail" | "timeout" | "not_run";

/** Injectable shell runner. Sync (like `runShell`) or async. May throw; callers must tolerate it. */
/** `env` = per-repo environment (venv, cache dirs); runners that do not support it ignore it. */
export type ShellRunner = (cmd: string, cwd: string, timeoutMs: number, env?: Record<string, string>) => ShellResult | Promise<ShellResult>;

/**
 * True when this result must count against the candidate: a REQUIRED gate that failed/errored and was NOT
 * already broken on the base. (baselineBroken results are excluded; a gate that was green on the base and is
 * red now has no baselineBroken flag, so it blocks.)
 */
export function isBlockingFailure(r: Pick<GateResult, "required" | "status" | "baselineBroken">): boolean {
  return r.required && (r.status === "fail" || r.status === "error") && r.baselineBroken !== true;
}
