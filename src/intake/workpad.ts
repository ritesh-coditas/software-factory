import type { EventRecord, WoState, WorkOrder } from "../schemas/index.ts";
import { WORKPAD_MARKER } from "./types.ts";

export const WORKPAD_MAX_CHARS = 6000;
const TIMELINE_EVENTS = 12;

export interface WorkpadInput {
  wo: WorkOrder;
  events: EventRecord[];
  artifacts: { kind: string; version: number }[];
  usage: { tokensIn: number; tokensOut: number; usd: number };
  receiptSummary?: string;
  escalationHint?: string;
}

const MEANING: Record<WoState, string> = {
  created: "queued; the factory has not started on it yet",
  triage: "the factory is classifying the work (bug / feature / size)",
  awaiting_decomposition_approval: "this looks too big for one change; a split into smaller work orders is waiting for your decision",
  split: "split into smaller work orders (they carry on separately)",
  spec_drafting: "the factory is writing the spec (acceptance criteria)",
  awaiting_spec_approval: "the spec is ready and waiting for your approval before any code is written",
  test_authoring: "writing acceptance tests from the approved spec",
  exploring: "exploring the code to map every criterion to the files to change",
  planning: "planning the implementation tasks",
  implementing: "writing the code",
  integrating: "running the full checks on the combined change",
  reviewing: "automated review of the change",
  delivering: "preparing the delivery branch and receipt",
  awaiting_merge: "the change is delivered and waiting for you to review and merge it",
  done: "merged; this work order is finished",
  escalated: "the factory is stuck and needs a human",
  cancelled: "cancelled; nothing more will happen",
  absorbed: "folded into another work order (an amendment to it, or a duplicate); follow that one",
};

function nextSteps(wo: WorkOrder, events: EventRecord[], hint?: string): string[] {
  switch (wo.state) {
    case "awaiting_spec_approval":
      return ["Read the spec, then comment one of:", "- `/approve` to accept the spec and start building", "- `/reject <what to change>` to send it back for a redraft"];
    case "awaiting_decomposition_approval":
      return ["Check the proposed split, then comment one of:", "- `/approve` to accept the split", "- `/reject <what to change>` to send it back"];
    case "awaiting_merge": {
      const delivered = [...events].reverse().find((e) => e.type === "delivered");
      const branch = delivered && typeof delivered.payload.branch === "string" ? ` (branch \`${delivered.payload.branch}\`)` : "";
      return [`Review the delivery${branch} and the receipt below, then comment one of:`, "- `/merged` after you have merged it", "- `/reject-merge <what is wrong>` to send it back for rework"];
    }
    case "escalated": {
      const lines = [`Reason: ${clip(wo.escalationReason ?? "unspecified", 500)}`];
      if (hint) lines.push(`Hint: ${clip(hint, 500)}`);
      lines.push("Fix or answer the problem, then comment one of:", "- `/resume` to let the factory continue", "- `/cancel` to stop this work order");
      return lines;
    }
    case "done":
    case "cancelled":
    case "split":
      return ["Nothing to do."];
    default:
      return ["Nothing to do right now; the factory is working. (`/cancel` stops it.)"];
  }
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 3)}...`;
}

function eventLine(e: EventRecord): string {
  const arrow = e.fromState && e.toState ? ` ${e.fromState} -> ${e.toState}` : "";
  return `- ${e.at.replace(/\.\d+Z$/, "Z")} ${e.type}${arrow} (${e.actor})`;
}

function cost(u: WorkpadInput["usage"]): string {
  const tokens = `${u.tokensIn} in / ${u.tokensOut} out tokens`;
  if (u.usd > 0) return `$${u.usd < 0.01 ? u.usd.toFixed(4) : u.usd.toFixed(2)} (${tokens})`;
  return u.tokensIn + u.tokensOut > 0 ? `n/a, unpriced models (${tokens})` : "n/a (nothing spent yet)";
}

/** Deterministic markdown for the single tracker comment. Contains no timestamps of its own, so identical state renders identically. */
export function renderWorkpad(input: WorkpadInput): string {
  const { wo, events, artifacts, usage } = input;
  const parts: string[] = [];
  parts.push(WORKPAD_MARKER);
  parts.push(`## Factory workpad: ${clip(wo.title, 120)}`);
  parts.push(`**Status: \`${wo.state}\`**: ${MEANING[wo.state]}`);
  parts.push(`Work order \`${wo.id}\`${wo.kind !== "unknown" ? `, ${wo.kind}` : ""}${wo.size ? `, size ${wo.size}` : ""}`);
  parts.push(["### What you need to do", ...nextSteps(wo, events, input.escalationHint)].join("\n"));
  if (input.receiptSummary) parts.push(["### Receipt", clip(input.receiptSummary, 1200)].join("\n"));
  const recent = events.slice(-TIMELINE_EVENTS);
  const skipped = events.length - recent.length;
  parts.push(["### Timeline", ...(skipped > 0 ? [`(${skipped} earlier events omitted)`] : []), ...(recent.length ? recent.map(eventLine) : ["- no events yet"])].join("\n"));
  if (artifacts.length) {
    const latest = new Map<string, number>();
    for (const a of artifacts) latest.set(a.kind, Math.max(latest.get(a.kind) ?? 0, a.version));
    parts.push(`Artifacts: ${[...latest].map(([k, v]) => `${k} v${v}`).join(", ")}`);
  }
  parts.push(`Cost: ${cost(usage)}`);
  parts.push("_Updated automatically by the factory. Commands go on their own line of a comment._");
  const out = parts.join("\n\n");
  if (out.length <= WORKPAD_MAX_CHARS) return out;
  return `${out.slice(0, WORKPAD_MAX_CHARS - 40).trimEnd()}\n\n...(truncated)`;
}
