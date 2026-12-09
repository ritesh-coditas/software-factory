import type { PipelineDeps, RunOptions, RunSummary, Stage } from "./types.ts";

/** STUB (replaced by the real loop in the orchestration step). Signature is the contract the CLI codes against. */
export const STAGES: Partial<Record<string, Stage>> = {};

export async function runWorkOrder(_deps: PipelineDeps, woId: string, _opts: RunOptions = {}): Promise<RunSummary> {
  return { woId, stoppedBecause: "not_found", state: "unknown", steps: [], message: "orchestrator not implemented yet" };
}
