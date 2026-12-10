import { buildEscalationReport } from "./escalation.ts";
import { harvestLearnings, recordLearning } from "./memory.ts";
import { ARTIFACT, type PipelineDeps } from "./types.ts";

export const ESCALATION_ARTIFACT = "escalation";

/**
 * Post-transition bookkeeping (best effort, never throws): when a work order escalates, is delivered or finishes,
 *  - harvest learnings (review findings, invalid-test/plan reasons, failures) into the per-repo memory (deduped), and
 *  - on escalation store a human-readable escalation report artifact (the tracker workpad / `intent show` use it).
 */
export function afterTransition(deps: PipelineDeps, woId: string): void {
  try {
    const wo = deps.store.getWorkOrder(woId);
    if (!wo) return;
    if (wo.state !== "escalated" && wo.state !== "awaiting_merge" && wo.state !== "done") return;
    const review = deps.store.getArtifact<Record<string, unknown>>(woId, ARTIFACT.review)?.body;
    for (const l of harvestLearnings(deps.store.listEvents(woId), { review: review as never, woId })) recordLearning(deps.paths.dataDir, wo.repoId, l);
    if (wo.state === "escalated") {
      const r = buildEscalationReport(deps, woId);
      const prev = deps.store.getArtifact<{ markdown: string }>(woId, ESCALATION_ARTIFACT)?.body;
      if (prev?.markdown !== r.markdown) deps.store.putArtifact(woId, ESCALATION_ARTIFACT, r);
    }
  } catch (e) {
    deps.log(`post-transition hook failed for ${woId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
