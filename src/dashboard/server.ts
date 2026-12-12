import { ARTIFACT_RELATION_REQUEST, type RelationRequest } from "../pipeline/followup.ts";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { allowedEvents, IllegalTransition, isTerminal } from "../core/machine.ts";
import { leaseKey } from "../pipeline/orchestrator.ts";
import { modelsUsed, totalUsage } from "../pipeline/common.ts";
import { redactSecrets } from "../pipeline/receipt.ts";
import { ARTIFACT, HUMAN_GATES, type PipelineDeps, type Usage } from "../pipeline/types.ts";
import { WO_STATES, type EventType, type Plan, type ReviewVerdict, type Spec, type WorkOrder } from "../schemas/index.ts";
import { InvalidPayload, NotFoundError, VersionConflict } from "../store/index.ts";
import type { IntegrationArtifact } from "../pipeline/types.ts";
import { listRepos, loadRepoConfig, onboardRepo, resolveSource } from "../onboard/index.ts";
import { resolveRoles, roleWarnings } from "../pipeline/config.ts";
import { envProblems } from "../models/registry.ts";
import { clearModelSettings, effectiveConfig, listPresets, loadModelSettings, ModelSettingsSchema, ROLE_NAMES, saveModelSettings, unknownRefs, type ModelSettings } from "../pipeline/settings.ts";
import { ActivityLog, LEVELS, SOURCES, watchStore, type Level, type Source } from "./activity.ts";
import { renderPage } from "./page.ts";
import { RunManager, type RunFn } from "./runner.ts";
import { approveDecomposition, blockedWorkOrders, childrenOf, familyStatus } from "../pipeline/children.ts";
import { ARTIFACT_DEPS, type DepsArtifact } from "../pipeline/decompose.ts";
import { checkDeliveryMerged, deliveryInfo, notMergedMessage } from "../pipeline/mergecheck.ts";

/**
 * Local read-mostly dashboard (node:http only, no dependencies).
 *
 * Security posture: binds loopback only (unless allowRemote); read-only unless `actions`; the Host header is checked
 * (DNS-rebinding guard); POSTs need `X-Factory-Action: 1` plus a same-origin Origin; bodies are capped; every string that
 * leaves the process is passed through redactSecrets; errors are mapped to fixed messages (never raw messages or paths).
 * This module never reads the environment itself (redactSecrets does, to mask env secret values).
 */

export interface DashboardOptions {
  /** Default 4317; 0 picks an ephemeral port. */
  port?: number;
  /** Default 127.0.0.1. Anything non-loopback is refused unless allowRemote is true. */
  host?: string;
  allowRemote?: boolean;
  /** Enable the human-action POST endpoints (default false: read-only). */
  actions?: boolean;
  /** Recorded as `by` when a request does not name one (default "dashboard"). */
  actor?: string;
  /** Legacy hook: when set, POST .../run calls this instead of the built-in run manager. */
  onRun?: (woId: string) => void;
  /** Shared activity log (default: <data>/logs/activity.jsonl, loaded on start so history survives restarts). */
  activity?: ActivityLog;
  /** Poll the store and log every change, including ones made by other processes (default true). */
  watch?: boolean;
  watchIntervalMs?: number;
  /** Concurrent runs the built-in run manager allows (default 1). */
  concurrency?: number;
  /** Run function used by the run manager (default runWorkOrder); tests inject a stub. */
  runner?: RunFn;
  /** Environment used to tell which models have their keys set (Config page). Unset = not reported. */
  env?: NodeJS.ProcessEnv;
}

export interface DashboardHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

const MAX_BODY = 64 * 1024;
const WO_REF = new RegExp(String.fromCharCode(92)+"bwo_[a-z0-9]+");
const ID_RE = /^wo_[a-z0-9]+$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_STR = 4000;
const MAX_RECEIPT = 512 * 1024;
const MAX_TRANSCRIPTS = 500;
const MAX_TRANSCRIPT_TEXT = 200 * 1024;

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** Deep copy with every string redacted and clipped (what the dashboard shows must never carry a key). */
function clean<T>(v: T, max = MAX_STR): T {
  if (typeof v === "string") return (redactSecrets(v.length > max ? `${v.slice(0, max)}...(clipped)` : v) as unknown) as T;
  if (Array.isArray(v)) return v.map((x) => clean(x, max)) as unknown as T;
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = clean(x, max);
    return o as T;
  }
  return v;
}

const needsOf = (state: string): "human" | "escalated" | "running" | "done" | "cancelled" => {
  if (state === "escalated") return "escalated";
  if (state === "cancelled") return "cancelled";
  if (isTerminal(state as WorkOrder["state"])) return "done";
  if ((HUMAN_GATES as readonly string[]).includes(state)) return "human";
  return "running";
};

export async function startDashboard(deps: PipelineDeps, opts: DashboardOptions = {}): Promise<DashboardHandle> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 4317;
  const actionsOn = opts.actions === true;
  const actor = (opts.actor ?? "dashboard").slice(0, 100);
  if (!LOOPBACK.has(host) && opts.allowRemote !== true) {
    throw new Error(`refusing to bind the dashboard to non-loopback host "${host}" (pass allowRemote: true to override; it has no authentication)`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port ${port}`);
  const { store } = deps;
  const activity = opts.activity ?? new ActivityLog({ file: path.join(deps.paths.dataDir, "logs", "activity.jsonl") });
  const manager = new RunManager(deps, activity, { ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}), ...(opts.runner ? { runner: opts.runner } : {}), owner: `dash-${process.pid}` });
  const watcher = opts.watch === false ? undefined : watchStore(deps, activity, opts.watchIntervalMs ?? 1000);
  // Everything the stages print through deps.log lands in the activity log too (restored on close).
  const origLog = deps.log;
  deps.log = (m: string) => {
    try {
      origLog(m);
    } finally {
      const woRef = WO_REF.exec(m)?.[0];
      activity.append({ level: /fail|error|crash|threw|escalat/i.test(m) ? "warn" : "info", source: "log", ...(woRef ? { woId: woRef } : {}), msg: m });
    }
  };
  activity.append({ source: "runner", msg: `dashboard started (${actionsOn ? "controls enabled" : "read-only"})` });

  let boundPort = 0;
  const allowedHosts = new Set<string>();
  const hostOk = (h: string | undefined): boolean => opts.allowRemote === true || (h !== undefined && allowedHosts.has(h.toLowerCase()));

  /* ---------------------------- response helpers ---------------------------- */

  const baseHeaders = (csp: string): Record<string, string> => ({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": csp,
  });
  const API_CSP = "default-src 'none'; frame-ancestors 'none'";

  function sendJson(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    const text = JSON.stringify(clean(body));
    res.writeHead(status, { ...baseHeaders(API_CSP), "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), ...extra });
    res.end(text);
  }
  function sendPage(res: http.ServerResponse): void {
    const nonce = randomBytes(16).toString("base64url");
    const csp = `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
    const html = renderPage(nonce);
    res.writeHead(200, { ...baseHeaders(csp), "Content-Type": "text/html; charset=utf-8", "Content-Length": Buffer.byteLength(html) });
    res.end(html);
  }

  /* ------------------------------- read models ------------------------------ */

  const usageOf = (id: string): Usage => totalUsage(deps, id);
  const leaseHolder = (id: string): string | null => {
    const l = store.getLease(leaseKey(id));
    return l && Date.parse(l.expiresAt) > deps.now().getTime() ? l.owner : null;
  };
  const mustWo = (id: string): WorkOrder => {
    const wo = store.getWorkOrder(id);
    if (!wo) throw new HttpError(404, "work order not found");
    return wo;
  };

  /** Child -> unmet dependency ids, for every non-terminal, non-gate work order held back by its siblings. */
  const blockedMap = (): Map<string, string[]> => new Map(blockedWorkOrders(deps).map((b) => [b.wo.id, b.blockedBy]));
  const depsOf = (id: string): { index: number | null; dependsOn: string[] } => {
    const d = store.getArtifact<DepsArtifact>(id, ARTIFACT_DEPS)?.body;
    return { index: d?.index ?? null, dependsOn: d?.dependsOnWoIds ?? [] };
  };

  function listItem(w: WorkOrder, blocked: Map<string, string[]> = blockedMap()) {
    const d = depsOf(w.id);
    return {
      id: w.id,
      parentId: w.parentId ?? null,
      depIndex: d.index,
      dependsOn: d.dependsOn,
      blockedBy: blocked.get(w.id) ?? [],
      resumeState: w.resumeState ?? null,
      repo: w.repoId,
      title: w.title,
      state: w.state,
      kind: w.kind,
      size: w.size ?? null,
      counters: w.counters,
      escalationReason: w.escalationReason,
      updatedAt: w.updatedAt,
      usage: usageOf(w.id),
      needs: needsOf(w.state),
      lease: leaseHolder(w.id),
    };
  }

  function attemptsView(id: string) {
    return store.listAttempts(id).map((a) => ({ id: a.id, taskId: a.taskId, candidateId: a.candidateId, model: a.model, status: a.status, tokensIn: a.tokensIn, tokensOut: a.tokensOut, usd: a.usd, startedAt: a.startedAt, finishedAt: a.finishedAt }));
  }

  function detail(id: string) {
    const w = mustWo(id);
    const spec = store.getArtifact<Spec>(id, ARTIFACT.spec);
    const plan = store.getArtifact<Plan>(id, ARTIFACT.plan);
    const review = store.getArtifact<ReviewVerdict>(id, ARTIFACT.review);
    const integ = store.getArtifact<IntegrationArtifact>(id, ARTIFACT.integration);
    const receipt = store.getArtifact<Record<string, any>>(id, ARTIFACT.receipt);
    const attempts = attemptsView(id);
    const taskIds = [...new Set(attempts.map((a) => a.taskId))];
    const goals = new Map((plan?.body.tasks ?? []).map((t) => [t.id, t.goal]));
    const tasks = taskIds.map((taskId) => {
      const mine = attempts.filter((a) => a.taskId === taskId);
      return {
        taskId,
        goal: goals.get(taskId) ?? null,
        attempts: mine,
        tokensIn: mine.reduce((s, a) => s + a.tokensIn, 0),
        tokensOut: mine.reduce((s, a) => s + a.tokensOut, 0),
        usd: mine.reduce((s, a) => s + a.usd, 0),
      };
    });
    return {
      workOrder: { id: w.id, parentId: w.parentId, repoId: w.repoId, title: w.title, intent: w.intent, kind: w.kind, size: w.size ?? null, state: w.state, resumeState: w.resumeState, escalationReason: w.escalationReason, counters: w.counters, version: w.version, createdAt: w.createdAt, updatedAt: w.updatedAt },
      needs: needsOf(w.state),
      lease: leaseHolder(id),
      actions: actionsOn,
      allowedEvents: allowedEvents(w.state),
      usage: usageOf(id),
      models: modelsUsed(deps, id),
      artifacts: store.listArtifacts(id).map((a) => ({ kind: a.kind, version: a.version, createdAt: a.createdAt })),
      spec: spec ? { version: spec.version, problem: spec.body.problem, acceptance: spec.body.acceptance, outOfScope: spec.body.outOfScope, openQuestions: spec.body.openQuestions } : null,
      plan: plan ? { version: plan.version, tasks: plan.body.tasks.map((t) => ({ id: t.id, goal: t.goal, deps: t.deps, covers: t.covers })) } : null,
      review: review ? { version: review.version, verdict: review.body.verdict, findings: review.body.findings } : null,
      integration: integ
        ? { version: integ.version, branch: integ.body.branch, baseSha: integ.body.baseSha, headSha: integ.body.headSha, passed: integ.body.passed, coderModels: integ.body.coderModels, gates: integ.body.gates.map((g) => ({ name: g.name, status: g.status, required: g.required, durationMs: g.durationMs, exitCode: g.exitCode ?? null, baselineBroken: g.baselineBroken ?? false })) }
        : null,
      receipt: receipt ? { version: receipt.version, branch: receipt.body.branch ?? null, headSha: receipt.body.headSha ?? null, cost: receipt.body.cost ?? null } : null,
      tasks,
      deps: { ...depsOf(id), blockedBy: blockedMap().get(id) ?? [] },
      children: (() => {
        const kids = childrenOf(deps, id);
        if (!kids.length) return [];
        const blocked = blockedMap();
        return kids.map((k) => listItem(k, blocked));
      })(),
      family: childrenOf(deps, id).length ? familyStatus(deps, id) : null,
    };
  }

  function summary() {
    const all = store.listWorkOrders();
    const byState: Record<string, number> = Object.fromEntries(WO_STATES.map((s) => [s, 0]));
    const perModel = new Map<string, { model: string; calls: number; tokensIn: number; tokensOut: number; usd: number }>();
    let usage: Usage = { tokensIn: 0, tokensOut: 0, usd: 0 };
    for (const w of all) {
      byState[w.state] = (byState[w.state] ?? 0) + 1;
      for (const a of store.listAttempts(w.id)) {
        usage = { tokensIn: usage.tokensIn + a.tokensIn, tokensOut: usage.tokensOut + a.tokensOut, usd: usage.usd + a.usd };
        const m = perModel.get(a.model) ?? { model: a.model, calls: 0, tokensIn: 0, tokensOut: 0, usd: 0 };
        m.calls++;
        m.tokensIn += a.tokensIn;
        m.tokensOut += a.tokensOut;
        m.usd += a.usd;
        perModel.set(a.model, m);
      }
    }
    return {
      total: all.length,
      actions: actionsOn,
      runner: manager.status(),
      byState,
      usage,
      models: [...perModel.values()].sort((a, b) => b.usd - a.usd || a.model.localeCompare(b.model)),
      awaitingHuman: all.filter((w) => needsOf(w.state) === "human" || needsOf(w.state) === "escalated").map((w) => ({ id: w.id, title: w.title, state: w.state, since: w.updatedAt, needs: needsOf(w.state) })),
    };
  }

  function receiptText(id: string): { id: string; text: string } {
    mustWo(id);
    const file = path.join(deps.paths.receiptsDir, id, "receipt.md");
    let raw: string;
    try {
      const fd = fs.openSync(file, "r");
      try {
        const size = Math.min(fs.fstatSync(fd).size, MAX_RECEIPT);
        const buf = Buffer.alloc(size);
        fs.readSync(fd, buf, 0, size, 0);
        raw = buf.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      throw new HttpError(404, "no receipt for this work order");
    }
    return { id, text: raw };
  }

  function transcripts(id: string): Array<{ name: string; size: number }> {
    mustWo(id);
    const dir = path.join(deps.paths.transcriptsDir, id);
    const out: Array<{ name: string; size: number }> = [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true, recursive: true });
    } catch {
      return out;
    }
    for (const e of entries) {
      if (!e.isFile()) continue;
      const full = path.join(e.parentPath, e.name);
      try {
        out.push({ name: path.relative(dir, full).split(path.sep).join("/"), size: fs.statSync(full).size });
      } catch {
        /* vanished */
      }
      if (out.length >= MAX_TRANSCRIPTS) break;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /* --------------------------------- actions -------------------------------- */

  type Body = Record<string, unknown>;
  const optStr = (b: Body, k: string, max: number): string | undefined => {
    const v = b[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") throw new HttpError(400, `"${k}" must be a string`);
    const t = v.trim();
    if (t.length > max) throw new HttpError(400, `"${k}" is too long (max ${max})`);
    return t === "" ? undefined : t;
  };
  const feedbackOf = (b: Body): string => {
    const f = optStr(b, "feedback", 5000);
    if (!f) throw new HttpError(400, '"feedback" is required and must not be empty');
    return f;
  };

  function human(wo: WorkOrder, type: EventType, payload: Record<string, unknown>) {
    try {
      const r = store.applyTransition(wo.id, type, payload, { actor: "human", expectedVersion: wo.version });
      return { ok: true, id: wo.id, from: wo.state, to: r.wo.state, event: type };
    } catch (e) {
      if (e instanceof VersionConflict) throw new HttpError(409, "the work order changed concurrently; reload and retry");
      if (e instanceof IllegalTransition) throw new HttpError(409, `event "${type}" is not allowed in state "${wo.state}"`);
      if (e instanceof InvalidPayload) throw new HttpError(400, "invalid request payload");
      if (e instanceof NotFoundError) throw new HttpError(404, "work order not found");
      throw e;
    }
  }

  function perform(action: string, id: string, b: Body): unknown {
    const by = optStr(b, "by", 100) ?? actor;
    if (action === "reject" || action === "reject-merge") feedbackOf(b); // validate before touching state, like the CLI
    const wo = mustWo(id);
    const wrongState = (want: string) => new HttpError(409, `cannot ${action}: state is "${wo.state}", expected ${want}`);
    switch (action) {
      case "approve": {
        if (wo.state === "awaiting_spec_approval") {
          const spec = store.getArtifact(id, ARTIFACT.spec);
          if (!spec) throw new HttpError(409, "cannot approve: awaiting spec approval but no spec artifact exists");
          return human(wo, "spec_approved", { by, specVersion: spec.version });
        }
        if (wo.state === "awaiting_decomposition_approval") {
          // Same path as `intent approve`: create the children (with their deps), THEN move the parent to split.
          try {
            const { children } = approveDecomposition(deps, id, by);
            return { ok: true, id, from: wo.state, to: "split", event: "decomposition_approved", children: children.map((c) => c.id) };
          } catch (e) {
            if (e instanceof VersionConflict) throw new HttpError(409, "the work order changed concurrently; reload and retry");
            if (e instanceof IllegalTransition) throw new HttpError(409, `event "decomposition_approved" is not allowed in state "${wo.state}"`);
            if (e instanceof NotFoundError) throw new HttpError(404, "work order not found");
            if (e instanceof Error && /decomposition artifact|not awaiting_decomposition_approval/.test(e.message)) throw new HttpError(409, `cannot approve: ${e.message}`);
            throw e;
          }
        }
        throw wrongState("awaiting_spec_approval or awaiting_decomposition_approval");
      }
      case "reject": {
        const feedback = feedbackOf(b);
        if (wo.state === "awaiting_spec_approval") return human(wo, "spec_rejected", { by, feedback });
        if (wo.state === "awaiting_decomposition_approval") return human(wo, "decomposition_rejected", { by, feedback });
        throw wrongState("awaiting_spec_approval or awaiting_decomposition_approval");
      }
      case "merged": {
        const sha = optStr(b, "sha", 64);
        if (sha !== undefined && !/^[0-9a-f]{7,64}$/i.test(sha)) throw new HttpError(400, '"sha" must be 7-64 hex characters');
        if (wo.state !== "awaiting_merge") throw wrongState("awaiting_merge");
        if (b.force !== true) {
          // Dependents start from the client's default branch: refuse to record a merge that is not there.
          const check = checkDeliveryMerged(deps, wo);
          if (check.merged === false) throw new HttpError(409, notMergedMessage(check, deps.loadRepo(wo.repoId).sourcePath));
        }
        return human(wo, "merged", { by, ...(sha ? { sha } : {}) });
      }
      case "reject-merge": {
        const feedback = feedbackOf(b);
        if (wo.state !== "awaiting_merge") throw wrongState("awaiting_merge");
        return human(wo, "merge_rejected", { by, feedback });
      }
      case "resume": {
        const to = optStr(b, "to", 64);
        if (to !== undefined && !(WO_STATES as readonly string[]).includes(to)) throw new HttpError(400, '"to" is not a valid state');
        const note = optStr(b, "note", 2000);
        if (!allowedEvents(wo.state).includes("resume")) throw wrongState("escalated");
        return human(wo, "resume", { by, ...(note ? { note } : {}), ...(to ? { to } : {}), previousCounters: wo.counters });
      }
      case "cancel": {
        const reason = optStr(b, "reason", 2000);
        if (!allowedEvents(wo.state).includes("cancel")) throw new HttpError(409, `cannot cancel: state is "${wo.state}"`);
        return human(wo, "cancel", { by, ...(reason ? { reason } : {}) });
      }
      case "stop": {
        if (!manager.stop(id)) throw new HttpError(409, "this work order is not queued or running here");
        return { ok: true, id, stopping: true };
      }
      case "run": {
        if (needsOf(wo.state) !== "running") throw new HttpError(409, `nothing to run: state is "${wo.state}"`);
        if (leaseHolder(id) && !manager.isActive(id)) throw new HttpError(409, "another runner already holds this work order");
        if (!opts.onRun) {
          const maxSteps = b.maxSteps === undefined ? undefined : Number(b.maxSteps);
          if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 500)) throw new HttpError(400, '"maxSteps" must be an integer 1-500');
          const stopAt = optStr(b, "stopAt", 64);
          if (stopAt !== undefined && !(WO_STATES as readonly string[]).includes(stopAt)) throw new HttpError(400, '"stopAt" is not a valid state');
          if (manager.enqueue(id, { ...(maxSteps !== undefined ? { maxSteps } : {}), ...(stopAt ? { stopAt } : {}) }) !== "queued") throw new HttpError(409, "already queued or running (or the queue is full)");
          return { ok: true, id, started: true, state: wo.state };
        }
        try {
          opts.onRun(id);
        } catch (e) {
          deps.log(`dashboard: onRun failed for ${id}: ${redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
          throw new HttpError(500, "could not start the run");
        }
        return { ok: true, id, started: true, state: wo.state };
      }
    }
    throw new HttpError(404, "unknown action");
  }
  const ACTIONS = new Set(["approve", "reject", "merged", "reject-merge", "resume", "cancel", "run", "stop"]);
  const AFTER_RUN = new Set(["approve", "reject", "merged", "reject-merge", "resume"]);

  async function readBody(req: http.IncomingMessage): Promise<Body> {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY) throw new HttpError(413, "request body too large (max 64KB)", { Connection: "close" });
    // Manual reads (not `for await`): leaving an async iterator early destroys the socket and the client would see a reset instead of the 413.
    const chunks = await new Promise<Buffer[]>((resolve, reject) => {
      const parts: Buffer[] = [];
      let size = 0;
      let over = false;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (over) return;
        if (size > MAX_BODY) {
          over = true;
          parts.length = 0;
          reject(new HttpError(413, "request body too large (max 64KB)", { Connection: "close" }));
          return;
        }
        parts.push(c);
      });
      req.on("end", () => resolve(parts));
      req.on("error", () => reject(new HttpError(400, "could not read request body")));
    });
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new HttpError(400, "body is not valid JSON");
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "body must be a JSON object");
    return v as Body;
  }

  /* ----------------------- runner control, creation, log ---------------------- */

  function runnerAction(action: string, b: Body): unknown {
    switch (action) {
      case "pause":
        manager.pause();
        break;
      case "resume":
        manager.resume();
        break;
      case "concurrency": {
        const n = Number(b.n);
        if (!Number.isInteger(n) || n < 1 || n > 8) throw new HttpError(400, '"n" must be an integer 1-8');
        manager.setConcurrency(n);
        break;
      }
      case "stop-all":
        manager.stopAll();
        break;
      case "run-ready": {
        const max = b.max === undefined ? undefined : Number(b.max);
        if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 200)) throw new HttpError(400, '"max" must be an integer 1-200');
        return { queued: manager.runReady(max) };
      }
      default:
        throw new HttpError(404, "unknown runner action");
    }
    activity.append({ source: "action", msg: `runner ${action} by ${optStr(b, "by", 100) ?? actor}` });
    return manager.status();
  }

  /* ------------------------------- onboarding ------------------------------- */

  let onboarding = false;
  const repoView = (r: ReturnType<typeof listRepos>[number]) => ({
    repoId: r.repoId,
    name: r.name,
    sourcePath: r.sourcePath,
    stack: r.stack,
    defaultBranch: r.defaultBranch,
    headSha: r.headSha,
    onboardedAt: r.onboardedAt,
    fileCount: r.map.fileCount,
    linkDeps: r.linkDeps,
    envMode: r.envMode,
    uiKit: r.uiKit,
    setupCmd: r.setupCmd,
    linkPaths: r.linkPaths,
    commands: Object.fromEntries(Object.entries(r.commands).flatMap(([k, v]) => (typeof v === "object" ? [[k, { cmd: v.cmd, baseline: v.baseline }]] : [[k, { cmd: v, baseline: "n/a" }]]))),
    warnings: r.warnings,
  });

  async function onboardFromDashboard(b: Body) {
    let srcPath = optStr(b, "path", 1000);
    const repoId = optStr(b, "repoId", 128);
    const ref = optStr(b, "ref", 200);
    if (!srcPath) throw new HttpError(400, '"path" is required');
    srcPath = srcPath.replace(/^"(.*)"$/, "$1").trim(); // Windows "Copy as path" wraps the path in quotes
    if (srcPath.includes("\0") || !path.isAbsolute(srcPath)) throw new HttpError(400, "path must be an absolute path to a local git repository");
    for (const k of ["baseline", "linkDeps", "confirmRunClientCode"]) if (b[k] !== undefined && typeof b[k] !== "boolean") throw new HttpError(400, `"${k}" must be true or false`);
    const baseline = b.baseline === true;
    let linkPaths: string[] | undefined;
    if (b.linkPaths !== undefined) {
      if (!Array.isArray(b.linkPaths) || b.linkPaths.length > 20 || b.linkPaths.some((x) => typeof x !== "string" || x.length > 300)) throw new HttpError(400, '"linkPaths" must be a list of up to 20 short strings');
      linkPaths = (b.linkPaths as string[]).map((x) => x.trim()).filter(Boolean);
    }
    let commands: Partial<Record<"build" | "typecheck" | "lint" | "test", string | null>> | undefined;
    if (b.commands !== undefined) {
      if (!b.commands || typeof b.commands !== "object" || Array.isArray(b.commands)) throw new HttpError(400, '"commands" must be an object');
      commands = {};
      for (const [k, v] of Object.entries(b.commands as Record<string, unknown>)) {
        if (!["build", "typecheck", "lint", "test"].includes(k)) throw new HttpError(400, `unknown command "${k}" (build, typecheck, lint, test)`);
        if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) continue; // blank = keep the detected one
        if (typeof v !== "string" || v.length > 500 || /[\r\n\0]/.test(v)) throw new HttpError(400, `"${k}" command must be one line of at most 500 characters`);
        commands[k as "build" | "typecheck" | "lint" | "test"] = v.trim() === "-" ? null : v.trim();
      }
    }
    if (baseline && b.confirmRunClientCode !== true) throw new HttpError(400, "baseline executes the repo's own setup/build/test commands on this machine; send confirmRunClientCode: true to accept that");
    if (onboarding) throw new HttpError(409, "another onboarding is still running");
    onboarding = true;
    const by = optStr(b, "by", 100) ?? actor;
    try {
      let resolvedPath: string;
      try {
        resolvedPath = resolveSource(srcPath, ref).sourcePath;
      } catch (e) {
        const m = e instanceof Error ? e.message : "";
        if (/^onboard: /.test(m)) throw new HttpError(400, redactSecrets(m.replace(/^onboard: /, "")).slice(0, 300));
        deps.log(`dashboard: onboard failed to resolve source: ${redactSecrets(m).slice(0, 300)}`);
        throw new HttpError(400, "could not read that path as a git repository (check the path and the ref)");
      }
      if (repoId) {
        let existing;
        try {
          existing = loadRepoConfig(deps.paths.dataDir, repoId);
        } catch (e) {
          if (/invalid repoId/.test(e instanceof Error ? e.message : "")) throw new HttpError(400, "invalid repo id (letters, digits, '.', '_', '-'; must start alphanumeric)");
        }
        const norm = (x: string) => (process.platform === "win32" ? path.resolve(x).toLowerCase() : path.resolve(x));
        if (existing && norm(existing.sourcePath) !== norm(resolvedPath)) throw new HttpError(409, `repo id "${repoId}" already belongs to a different path`);
      }
      activity.append({ source: "action", msg: `onboarding ${path.basename(resolvedPath)} started by ${by}${baseline ? " (with baseline: runs the repo's own commands)" : ""}` });
      let cfg;
      try {
        cfg = await onboardRepo({ sourcePath: srcPath, dataDir: deps.paths.dataDir, ...(repoId ? { repoId } : {}), ...(ref ? { ref } : {}), runBaseline: baseline, linkDeps: b.linkDeps === true, ...(linkPaths && linkPaths.length ? { linkPaths } : {}), ...(commands && Object.keys(commands).length ? { commands } : {}) });
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        deps.log(`dashboard: onboarding failed: ${redactSecrets(m).slice(0, 300)}`);
        throw new HttpError(400, /^onboard: |^invalid repoId/.test(m) ? redactSecrets(m.replace(/^onboard: /, "")).slice(0, 300) : "onboarding failed (see the activity log)");
      }
      activity.append({ source: "action", msg: `onboarded repo ${cfg.repoId} (${cfg.stack}, ${cfg.defaultBranch} @ ${cfg.headSha.slice(0, 8)}) by ${by}`, data: { repo: cfg.repoId, warnings: cfg.warnings.length } });
      return { ok: true, repo: repoView(cfg) };
    } finally {
      onboarding = false;
    }
  }

  function createWorkOrder(b: Body) {
    const repo = optStr(b, "repo", 100);
    const title = optStr(b, "title", 200);
    const intent = optStr(b, "intent", 20_000);
    const ref = optStr(b, "ref", 200);
    if (!repo) throw new HttpError(400, '"repo" is required');
    if (!title) throw new HttpError(400, '"title" is required');
    if (!intent) throw new HttpError(400, '"intent" is required');
    try {
      deps.loadRepo(repo);
    } catch {
      throw new HttpError(400, "that repo is not onboarded (intent onboard <path>)");
    }
    // Follow-up relation: "auto" / absent = triage decides; "new", "amend:<wo>", "continue:<wo>" are explicit.
    const relRaw = optStr(b, "relation", 120);
    let relation: RelationRequest | undefined;
    if (relRaw && relRaw !== "auto") {
      const m = /^(new|amend|continue)(?::(\S+))?$/.exec(relRaw);
      if (!m || (m[1] !== "new" && !m[2])) throw new HttpError(400, '"relation" must be auto, new, amend:<wo> or continue:<wo>');
      if (m[2]) {
        const t = store.getWorkOrder(m[2]);
        if (!t || t.repoId !== repo) throw new HttpError(400, `${m[2]} is not a work order of repo ${repo}`);
      }
      relation = { relation: m[1] as RelationRequest["relation"], ...(m[2] && m[1] !== "new" ? { target: m[2] } : {}), by: optStr(b, "by", 100) ?? actor };
    }
    const w = store.createWorkOrder({ repoId: repo, title, intent, source: { adapter: "intent", ...(ref ? { ref } : {}) } });
    if (relation) store.putArtifact(w.id, ARTIFACT_RELATION_REQUEST, relation);
    activity.append({ source: "action", woId: w.id, msg: `work order created from the dashboard by ${optStr(b, "by", 100) ?? actor}: ${title}`, data: { repo } });
    if (b.run === true) manager.enqueue(w.id);
    return { ok: true, id: w.id, state: w.state };
  }

  function logQuery(p: URLSearchParams) {
    const num = (k: string) => {
      const v = p.get(k);
      return v !== null && /^\d+$/.test(v) ? Number(v) : undefined;
    };
    const level = p.get("level");
    const source = p.get("source");
    const wo = p.get("wo");
    if (level && !(LEVELS as readonly string[]).includes(level)) throw new HttpError(400, "invalid level");
    if (source && !(SOURCES as readonly string[]).includes(source)) throw new HttpError(400, "invalid source");
    if (wo && !ID_RE.test(wo)) throw new HttpError(400, "invalid work order id");
    const q = p.get("q");
    return {
      ...(num("after") !== undefined ? { after: num("after")! } : {}),
      ...(num("limit") !== undefined ? { limit: num("limit")! } : {}),
      ...(wo ? { wo } : {}),
      ...(level ? { level: level as Level } : {}),
      ...(source ? { source: source as Source } : {}),
      ...(q ? { q: q.slice(0, 200) } : {}),
    };
  }

  function stream(req: http.IncomingMessage, res: http.ServerResponse, p: URLSearchParams): void {
    const lastId = Number(req.headers["last-event-id"]);
    const after = Number.isFinite(lastId) && lastId > 0 ? lastId : /^\d+$/.test(p.get("after") ?? "") ? Number(p.get("after")) : activity.last;
    res.writeHead(200, { ...baseHeaders(API_CSP), "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.write("retry: 2000\n\n");
    const send = (e: { seq: number }) => res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
    for (const e of activity.query({ after, limit: 1000 }).entries) send(e);
    const unsub = activity.subscribe(send);
    const beat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    beat.unref?.();
    const done = () => {
      clearInterval(beat);
      unsub();
    };
    req.on("close", done);
    res.on("close", done);
  }

  function transcriptText(id: string, name: string): { name: string; text: string; truncated: boolean } {
    mustWo(id);
    if (!name || name.length > 300 || name.includes("..") || path.isAbsolute(name) || name.includes("\0")) throw new HttpError(400, "invalid transcript name");
    const root = path.resolve(deps.paths.transcriptsDir, id);
    const file = path.resolve(root, name);
    if (!file.startsWith(root + path.sep)) throw new HttpError(400, "invalid transcript name");
    try {
      const fd = fs.openSync(file, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, MAX_TRANSCRIPT_TEXT);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        return { name, text: buf.toString("utf8"), truncated: size > len };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      throw new HttpError(404, "transcript not found");
    }
  }

  /* ------------------------------ model settings ----------------------------- */

  const refStr = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

  function modelsView(): unknown {
    const roles = resolveRoles(deps.models, deps.config);
    const info = deps.configInfo;
    let saved: ModelSettings | undefined;
    try {
      saved = loadModelSettings(deps.paths.dataDir);
    } catch {
      saved = undefined;
    }
    return {
      editable: actionsOn && info !== undefined,
      source: info?.source ?? "injected config",
      preset: saved?.preset ?? (info ? path.basename(info.baseFile) : undefined),
      presets: info ? listPresets(info.configDir) : [],
      overrides: [...Object.keys(saved?.roles ?? {}), ...(saved?.fallback ? ["fallback"] : [])],
      roles: Object.fromEntries(ROLE_NAMES.map((k) => [k, roles[k].map(refStr)])),
      fallback: deps.config.fallback.map(refStr),
      candidates: deps.models.candidates.map((c) => {
        const problem = opts.env ? envProblems(deps.models, [c], opts.env)[0]?.problem : undefined;
        return { key: refStr(c), provider: c.provider, id: c.id, label: c.label ?? c.id, family: c.family ?? "?", verified: c.verified, ...(opts.env ? { usable: !problem } : {}), ...(problem ? { problem } : {}) };
      }),
      warnings: roleWarnings(deps.models, roles),
    };
  }

  /** Body: { reset: true } | { preset?: "pipeline.x.json", roles?: { role: ["provider/id", ...] }, fallback?: ["provider/id", ...] }. */
  function setModels(b: Body): unknown {
    const info = deps.configInfo;
    if (!info) throw new HttpError(409, "model settings cannot be changed for this dashboard (injected config)");
    const parseRefs = (v: unknown, what: string) => {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.includes("/"))) throw new HttpError(400, `${what} must be a list of "provider/id" strings`);
      return (v as string[]).map((x) => ({ provider: x.slice(0, x.indexOf("/")), id: x.slice(x.indexOf("/") + 1) }));
    };
    let next: ModelSettings;
    if (b.reset === true) next = {};
    else {
      const raw: Record<string, unknown> = {};
      if (typeof b.preset === "string" && b.preset) raw.preset = b.preset;
      if (b.roles !== undefined) {
        if (!b.roles || typeof b.roles !== "object" || Array.isArray(b.roles)) throw new HttpError(400, "roles must be an object");
        raw.roles = Object.fromEntries(Object.entries(b.roles as Record<string, unknown>).filter(([, v]) => Array.isArray(v) && v.length > 0).map(([k, v]) => [k, parseRefs(v, `roles.${k}`)]));
      }
      if (b.fallback !== undefined) raw.fallback = parseRefs(b.fallback, "fallback");
      const parsed = ModelSettingsSchema.safeParse(raw);
      if (!parsed.success) throw new HttpError(400, `invalid model settings: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`);
      next = parsed.data;
      const unknown = unknownRefs(deps.models, next);
      if (unknown.length) throw new HttpError(400, `unknown model(s): ${unknown.join(", ")} (not in config/models.json)`);
    }
    let eff;
    try {
      eff = effectiveConfig(info.configDir, info.baseFile, info.baseSource, Object.keys(next).length ? next : undefined);
    } catch (e) {
      throw new HttpError(400, redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300));
    }
    if (Object.keys(next).length) saveModelSettings(deps.paths.dataDir, next);
    else clearModelSettings(deps.paths.dataDir);
    // Stages resolve their models from deps.config when they start, so this applies from the next stage of every run.
    deps.config = eff.config;
    deps.configInfo = { ...info, source: eff.source };
    activity.append({ level: "warn", source: "action", msg: `models changed: ${eff.source} (applies from the next stage)` });
    return modelsView();
  }

  /* --------------------------------- routing -------------------------------- */

  function checkPostGuards(req: http.IncomingMessage): void {
    if (req.headers["x-factory-action"] !== "1") throw new HttpError(403, "missing X-Factory-Action header");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${req.headers.host}`) throw new HttpError(403, "cross-origin request refused");
    const site = req.headers["sec-fetch-site"];
    if (typeof site === "string" && site !== "same-origin" && site !== "none") throw new HttpError(403, "cross-site request refused");
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!hostOk(req.headers.host)) throw new HttpError(403, "unexpected Host header");
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://dashboard.invalid");
    const pathname = url.pathname;
    const seg = pathname.split("/").filter(Boolean);

    if (method !== "GET" && !(method === "POST" && actionsOn)) throw new HttpError(405, "method not allowed", { Allow: actionsOn ? "GET, POST" : "GET" });

    if (method === "POST") {
      const [a, b, id, action] = seg;
      if (a !== "api") throw new HttpError(405, "method not allowed", { Allow: "GET" });
      if (b === "runner" && seg.length === 3) {
        checkPostGuards(req);
        return sendJson(res, 200, runnerAction(id!, await readBody(req)));
      }
      if (b === "work-orders" && seg.length === 2) {
        checkPostGuards(req);
        return sendJson(res, 201, createWorkOrder(await readBody(req)));
      }
      if (b === "models" && seg.length === 2) {
        checkPostGuards(req);
        return sendJson(res, 200, setModels(await readBody(req)));
      }
      if (b === "repos" && seg.length === 2) {
        checkPostGuards(req);
        return sendJson(res, 201, await onboardFromDashboard(await readBody(req)));
      }
      if (b !== "work-orders" || !id || !action || seg.length !== 4) throw new HttpError(405, "method not allowed", { Allow: "GET" });
      if (!ACTIONS.has(action)) throw new HttpError(404, "unknown action");
      checkPostGuards(req);
      if (!ID_RE.test(id)) throw new HttpError(400, "invalid work order id");
      const body = await readBody(req);
      const result = perform(action, id, body);
      activity.append({ source: "action", woId: id, msg: `${action} by ${optStr(body, "by", 100) ?? actor}${typeof body.feedback === "string" ? `: ${body.feedback}` : typeof body.note === "string" ? `: ${body.note}` : ""}`, data: { action, ...(body.run === true ? { run: true } : {}) } });
      if (body.run === true && AFTER_RUN.has(action)) {
        const now = store.getWorkOrder(id);
        if (now && needsOf(now.state) === "running") manager.enqueue(id);
      }
      return sendJson(res, action === "run" ? 202 : 200, result);
    }

    if (pathname === "/") return sendPage(res);
    if (pathname === "/healthz") return sendJson(res, 200, { ok: true });
    if (pathname === "/api/summary") return sendJson(res, 200, summary());
    if (pathname === "/api/work-orders") {
      const blocked = blockedMap();
      return sendJson(res, 200, store.listWorkOrders().map((w) => listItem(w, blocked)));
    }
    if (pathname === "/api/runner") return sendJson(res, 200, manager.status());
    if (pathname === "/api/repos") return sendJson(res, 200, listRepos(deps.paths.dataDir).map(repoView));
    if (pathname === "/api/roles") {
      const roles = resolveRoles(deps.models, deps.config);
      return sendJson(res, 200, { roles: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, (v as Array<{ provider: string; id: string }>).map((m) => `${m.provider}/${m.id}`)])), warnings: roleWarnings(deps.models, roles) });
    }
    if (pathname === "/api/models") return sendJson(res, 200, modelsView());
    if (pathname === "/api/log") return sendJson(res, 200, activity.query(logQuery(url.searchParams)));
    if (pathname === "/api/stream") return stream(req, res, url.searchParams);
    if (seg[0] === "api" && seg[1] === "work-orders" && seg.length >= 3 && seg.length <= 4) {
      const id = seg[2]!;
      if (!ID_RE.test(id)) throw new HttpError(400, "invalid work order id");
      const sub = seg[3];
      if (sub === undefined) return sendJson(res, 200, detail(id));
      if (sub === "events") return sendJson(res, 200, (mustWo(id), store.listEvents(id)));
      if (sub === "attempts") return sendJson(res, 200, (mustWo(id), attemptsView(id)));
      if (sub === "receipt") return sendJson(res, 200, receiptText(id));
      if (sub === "delivery") {
        const w = mustWo(id);
        return sendJson(res, 200, { ...deliveryInfo(deps, w, { checkMerge: w.state === "awaiting_merge" }), workRoot: deps.paths.workRoot, dataDir: deps.paths.dataDir });
      }
      if (sub === "transcripts") return sendJson(res, 200, transcripts(id));
      if (sub === "transcript") return sendJson(res, 200, transcriptText(id, url.searchParams.get("name") ?? ""));
    }
    throw new HttpError(404, "not found");
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return void res.end();
      if (e instanceof HttpError) {
        sendJson(res, e.status, { error: e.message }, e.headers);
        if (e.status === 413) {
          // Discard what the client is still sending, but never wait for it forever.
          req.resume();
          setTimeout(() => req.destroy(), 2000).unref();
        }
        return;
      }
      deps.log(`dashboard: unexpected error: ${redactSecrets(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
      sendJson(res, 500, { error: "internal error" });
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  boundPort = addr.port;
  for (const h of new Set([host, "localhost", "127.0.0.1", "[::1]"])) allowedHosts.add(`${h.includes(":") && !h.startsWith("[") ? `[${h}]` : h}:${boundPort}`.toLowerCase());
  server.on("error", (e) => deps.log(`dashboard: server error: ${redactSecrets(e.message).slice(0, 200)}`));

  const shownHost = host.includes(":") ? `[${host}]` : host;
  return {
    url: `http://${shownHost}:${boundPort}`,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        watcher?.stop();
        manager.stopAll();
        deps.log = origLog;
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
