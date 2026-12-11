import type { WoState } from "../schemas/index.ts";
import { deliverStage } from "./deliver.ts";
import { exploreStage } from "./explore.ts";
import { implementStage } from "./implement.ts";
import { integrateStage } from "./integrate.ts";
import { planStage } from "./plan.ts";
import { reviewStage } from "./review.ts";
import { specStage } from "./spec.ts";
import { testAuthorStage } from "./testauthor.ts";
import { triageStage } from "./triage.ts";
import type { Stage } from "./types.ts";

/** `created -> triage` has no model call: the runner just records that work started. */
export const startStage: Stage = async () => ({ type: "started", payload: {} });

/** State -> stage. States not listed here are human gates or terminal (the orchestrator stops there). */
export function defaultStages(): Partial<Record<WoState, Stage>> {
  return {
    created: startStage,
    triage: triageStage,
    spec_drafting: specStage,
    test_authoring: testAuthorStage,
    exploring: exploreStage,
    planning: planStage,
    implementing: implementStage,
    integrating: integrateStage,
    reviewing: reviewStage,
    delivering: deliverStage,
  };
}
