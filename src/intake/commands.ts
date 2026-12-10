import type { ApprovalKind, ApprovalSignal } from "./types.ts";

const COMMAND_RE = /^\/(approve|reject-merge|reject|merged|resume|cancel)(?![\w-])\s*(.*)$/i;
const KIND: Record<string, ApprovalKind> = { approve: "approve", reject: "reject", merged: "merged", "reject-merge": "reject_merge", resume: "resume", cancel: "cancel" };
const TAKES_TEXT = new Set<ApprovalKind>(["reject", "reject_merge", "cancel"]);

function unquote(s: string): string {
  const t = s.trim();
  const m = /^(["'“‘])([\s\S]*)(["'”’])$/.exec(t);
  return m ? m[2]!.trim() : t;
}

/**
 * Parse slash commands out of ONE comment body. A command must start its own line (`/approve`, `/reject <feedback>`,
 * `/merged`, `/reject-merge <feedback>`, `/resume`, `/cancel [reason]`). Lines inside ``` fences and quoted lines (`> ...`)
 * are ignored. For reject/reject-merge/cancel the feedback is the rest of the line plus any following non-blank,
 * non-command lines (so multi-line feedback works); surrounding quotes are stripped.
 */
export function parseCommands(body: string, meta: { by: string; byId?: string; at: string; id: string }): ApprovalSignal[] {
  const out: ApprovalSignal[] = [];
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let fenced = false;
  let current: { kind: ApprovalKind; parts: string[] } | null = null;
  const flush = (): void => {
    if (!current) return;
    const sig: ApprovalSignal = { kind: current.kind, by: meta.by, at: meta.at, id: meta.id };
    if (meta.byId !== undefined) sig.byId = meta.byId;
    const fb = unquote(current.parts.map(unquote).join("\n"));
    if (TAKES_TEXT.has(current.kind) && fb) sig.feedback = fb;
    out.push(sig);
    current = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```") || line.startsWith("~~~")) {
      fenced = !fenced;
      flush();
      continue;
    }
    if (fenced) continue;
    const m = COMMAND_RE.exec(line);
    if (m) {
      flush();
      current = { kind: KIND[m[1]!.toLowerCase()]!, parts: m[2] ? [m[2]] : [] };
      continue;
    }
    if (current && line !== "" && !line.startsWith(">") && TAKES_TEXT.has(current.kind)) {
      current.parts.push(line);
      continue;
    }
    flush();
  }
  flush();
  return out;
}
