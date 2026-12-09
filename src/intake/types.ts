/**
 * M4 intake contract. An adapter is a thin, injectable-fetch wrapper around ONE tracker (GitHub Issues / Jira).
 * It never decides anything: it lists candidate tickets, writes ONE workpad comment per ticket, and turns
 * human slash-commands in comments into `ApprovalSignal`s. `syncIntake` (sync.ts) maps signals to state-machine events.
 */

export interface IntakeItem {
  /** Stable tracker reference: `owner/name#123` (github) or the issue key `PROJ-123` (jira). */
  ref: string;
  title: string;
  /** Plain text/markdown body (the work order's intent). */
  body: string;
  url?: string;
  labels: string[];
  updatedAt?: string;
}

export type ApprovalKind = "approve" | "reject" | "merged" | "reject_merge" | "resume" | "cancel";

export interface ApprovalSignal {
  kind: ApprovalKind;
  /** Display handle of the commenter (github login / jira display name). */
  by: string;
  /** Stable id of the commenter when the tracker has one (jira accountId). Used by the `allowedUsers` check next to `by`. */
  byId?: string;
  /** Free text after `/reject` and `/reject-merge` (also carried for `/cancel` as the reason). */
  feedback?: string;
  /** ISO timestamp of the comment. */
  at: string;
  /** Comment id (several signals from one comment share it). Ids are compared numerically when both are numeric. */
  id: string;
}

export interface IntakeAdapter {
  name: "github" | "jira" | "intent";
  /** Open tickets carrying the intake label. */
  poll(): Promise<IntakeItem[]>;
  /** Create-or-update THE workpad comment (identified by a hidden marker). Never creates a second one. */
  postWorkpad(ref: string, markdown: string): Promise<void>;
  /** Slash commands from human comments, oldest first, only from comments newer than `sinceId`. */
  readSignals(ref: string, sinceId?: string): Promise<ApprovalSignal[]>;
  setLabel(ref: string, label: string, on: boolean): Promise<void>;
}

export type IntakeErrorKind = "config" | "http" | "rate_limited" | "network" | "bad_response";

/** Thrown by adapters. `message` never contains a token (scrubbed at construction sites). */
export class IntakeError extends Error {
  readonly retryAfterMs?: number;
  readonly status?: number;
  constructor(
    public readonly kind: IntakeErrorKind,
    message: string,
    opts: { retryAfterMs?: number; status?: number } = {},
  ) {
    super(message);
    this.name = "IntakeError";
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.status !== undefined) this.status = opts.status;
  }
}

/** Hidden marker that identifies the workpad comment on the tracker. */
export const WORKPAD_MARKER = "<!-- factory-workpad -->";
