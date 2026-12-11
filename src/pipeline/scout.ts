import fs from "node:fs";
import path from "node:path";
import { normalizeRepoPath } from "../gates/scopeGate.ts";
import { tryGit } from "../vcs/util.ts";
import type { ScoutPayload, WorkerTask } from "../worker/types.ts";
import { clip, recordUsage } from "./common.ts";
import { resolveRoles } from "./config.ts";
import { filesReadIn } from "./implement.ts";
import type { PipelineDeps } from "./types.ts";

/**
 * Read-only repo scout. The test author and the planner are single JSON calls that never see the repository, so they
 * guessed file names (a test that read the licence banner instead of the button; a whitelist naming a service that does
 * not exist). Before those calls a short pi session with read/grep/find/ls looks at the real code and reports where
 * things are. The factory then checks every path it reports and pins the real lines into the JSON call's prompt.
 * A scout failure never blocks the stage: it continues without findings, as before.
 */

export type ScoutStage = "spec" | "test_author" | "plan";

export interface ScoutKeyFile {
  path: string;
  lines?: string;
  why: string;
}

/** An answer the scout gave to one of its questions; `verified` = at least one evidence path exists. */
export interface ScoutAnswer {
  question: string;
  answer: string;
  /** Evidence that exists in the scouted tree ("path" or "path:lines"). */
  evidence: string[];
  verified: boolean;
}

/** Stored per work order and stage; reused while `key` is unchanged (retries of the same stage do not re-scout). */
export interface ScoutReport {
  key: string;
  stage: ScoutStage;
  model: string;
  /** Whether the scout called submit_result. Otherwise key files are only what it read. */
  submitted: boolean;
  summary: string;
  facts: string[];
  /** Verified: every path exists in the scouted tree. */
  keyFiles: ScoutKeyFile[];
  /** Paths the scout reported that do not exist (kept for audit, never shown to the next model as facts). */
  dropped: string[];
  /** Answers to the explicit questions (evidence verified against the tree). */
  answers: ScoutAnswer[];
  /** Things the scout searched for and did not find. */
  missing: string[];
  /** Rendered section for the next model's prompt. */
  text: string;
}

export const scoutArtifact = (stage: ScoutStage): string => `scout_${stage}`;

export interface ScoutRequest {
  woId: string;
  stage: ScoutStage;
  /** Directory to explore (a worktree at the right commit). */
  cwd: string;
  /** What to find out. */
  question: string;
  /** Cache key: same key = same tree + same question, so a stored report is reused. */
  key: string;
}

/** Run (or reuse) the scout for one stage. Undefined when disabled, unconfigured or nothing usable came back. */
export async function scoutRepo(deps: PipelineDeps, req: ScoutRequest): Promise<ScoutReport | undefined> {
  const cfg = deps.config.scout;
  if (!cfg.enabled) return undefined;
  const stored = deps.store.getArtifact<ScoutReport>(req.woId, scoutArtifact(req.stage))?.body;
  if (stored && stored.key === req.key) return stored;

  const model = resolveRoles(deps.models, deps.config).scout[0];
  if (!model) return undefined;
  const modelName = `${model.provider}/${model.id}`;

  const n = deps.store.listAttempts(req.woId, { taskId: `scout_${req.stage}` }).length + 1;
  const transcriptPath = path.join(deps.paths.transcriptsDir, req.woId, "scout", `${req.stage}-${n}.jsonl`);
  const task: WorkerTask = {
    id: `scout_${req.stage}`,
    cwd: req.cwd,
    goal: req.question,
    mode: "scout",
    filesWhitelist: [],
    protectedFiles: ["**"],
    budget: { maxTurns: cfg.maxTurns, maxTokens: cfg.maxTokens, timeoutMs: cfg.timeoutMs },
    retry: { maxRetries: deps.config.worker.providerRetries, baseDelayMs: deps.config.worker.providerRetryBaseMs },
    exploreNudgeAt: 0,
  };

  deps.log(`scout ${req.stage}: exploring with ${modelName}`);
  let payload: ScoutPayload | undefined;
  let status = "error";
  const before = dirtyPaths(req.cwd);
  try {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const r = await deps.worker(task, model, { agentDir: deps.paths.agentDir, transcriptPath }).finally(() => undoScoutChanges(deps, req, before));
    payload = r.scout;
    status = r.status;
    recordUsage(deps, req.woId, `scout_${req.stage}`, modelName, { tokensIn: r.metrics.tokensIn, tokensOut: r.metrics.tokensOut, usd: r.metrics.costUsd }, payload ? "passed" : "failed", {
      status: r.status,
      failure: r.failure,
      turns: r.metrics.turns,
      ...(r.error ? { error: clip(r.error, 300) } : {}),
    });
  } catch (e) {
    deps.log(`scout ${req.stage}: crashed (${(e as Error).message}); continuing without findings`);
    return undefined;
  }

  // Without a submit, what the scout opened is still better grounding than nothing.
  const reported: ScoutKeyFile[] = payload?.key_files ?? filesReadIn(transcriptPath, 10).map((p) => ({ path: p, why: "opened by the scout" }));
  const { keyFiles, dropped } = verifyKeyFiles(req.cwd, reported);
  if (!payload && keyFiles.length === 0) {
    deps.log(`scout ${req.stage}: no findings (${status}); continuing without them`);
    return undefined;
  }
  const report: ScoutReport = {
    key: req.key,
    stage: req.stage,
    model: modelName,
    submitted: !!payload,
    summary: payload?.summary ?? "",
    facts: payload?.facts ?? [],
    keyFiles,
    dropped,
    answers: verifyAnswers(req.cwd, payload?.answers ?? []),
    missing: payload?.missing ?? [],
    text: "",
  };
  report.text = renderScoutReport(req.cwd, report, cfg.excerptPad, cfg.maxChars);
  deps.store.putArtifact(req.woId, scoutArtifact(req.stage), report);
  deps.log(`scout ${req.stage}: ${keyFiles.length} verified file(s)${dropped.length ? `, ${dropped.length} dropped (do not exist: ${dropped.slice(0, 5).join(", ")})` : ""}`);
  return report;
}

/** `git status --porcelain` paths of cwd (null when git fails). */
export function dirtyPaths(cwd: string): Set<string> | null {
  const r = tryGit(cwd, ["status", "--porcelain", "-uall", "-z"]);
  if (r.code !== 0) return null;
  return new Set(r.stdout.split("\0").filter(Boolean).map((e) => e.slice(3)));
}

/**
 * A scout cannot write (no write tools, guard blocks), but the tree it explores is the integration worktree every later
 * stage builds on: anything that appeared or changed during the scout is put back, and said so loudly.
 */
function undoScoutChanges(deps: PipelineDeps, req: ScoutRequest, before: Set<string> | null): void {
  revertStrayChanges(deps, req.cwd, before, `scout ${req.stage}`);
}

/** Put back anything a read-only session changed in `cwd` (compared with `before`, from dirtyPaths). */
export function revertStrayChanges(deps: Pick<PipelineDeps, "log">, cwd: string, before: Set<string> | null, label: string): void {
  if (!before) return;
  const after = dirtyPaths(cwd);
  if (!after) return;
  const changed = [...after].filter((p) => !before.has(p));
  if (changed.length === 0) return;
  deps.log(`${label}: reverting ${changed.length} unexpected change(s): ${changed.slice(0, 5).join(", ")}`);
  for (const p of changed) {
    if (tryGit(cwd, ["ls-files", "--error-unmatch", "--", p]).code === 0) tryGit(cwd, ["checkout", "--", p]);
    else fs.rmSync(path.join(cwd, p), { force: true, recursive: true });
  }
}

/** Keep reported files that exist under cwd (normalised, de-duplicated); the rest go to `dropped`. */
export function verifyKeyFiles(cwd: string, files: readonly ScoutKeyFile[]): { keyFiles: ScoutKeyFile[]; dropped: string[] } {
  const keyFiles: ScoutKeyFile[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const rel = normalizeRepoPath(f.path.replace(/:(\d+)(?:-\d+)?$/, ""));
    if (!rel || seen.has(rel.toLowerCase())) {
      if (!rel) dropped.push(f.path);
      continue;
    }
    let isFile = false;
    try {
      isFile = fs.statSync(path.join(cwd, rel)).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      dropped.push(rel);
      continue;
    }
    seen.add(rel.toLowerCase());
    // "path:218" written into the path field: move the line into `lines`.
    const fromPath = /:(\d+(?:-\d+)?)$/.exec(f.path)?.[1];
    const lines = f.lines ?? fromPath;
    keyFiles.push({ path: rel, why: f.why, ...(lines ? { lines } : {}) });
  }
  return { keyFiles, dropped };
}

/** Keep only evidence references that exist under cwd; an answer with none left is marked unverified (never dropped: "not found" answers have no file). */
export function verifyAnswers(cwd: string, answers: ReadonlyArray<{ question: string; answer: string; evidence?: string[] }>): ScoutAnswer[] {
  return answers.map((a) => {
    const evidence: string[] = [];
    for (const raw of a.evidence ?? []) {
      const m = /^(.*?)(?::(\d+(?:-\d+)?))?$/.exec(raw.trim());
      const rel = normalizeRepoPath(m?.[1] ?? "");
      if (!rel) continue;
      try {
        fs.statSync(path.join(cwd, rel));
        evidence.push(m?.[2] ? `${rel}:${m[2]}` : rel);
      } catch {
        /* does not exist: not evidence */
      }
    }
    return { question: a.question.trim(), answer: a.answer.trim(), evidence, verified: evidence.length > 0 };
  });
}

/** Evidence paths (line suffix stripped) of all answers. */
export function evidencePaths(answers: ReadonlyArray<{ evidence: string[] }>): string[] {
  return [...new Set(answers.flatMap((a) => a.evidence.map((e) => e.replace(/:\d+(?:-\d+)?$/, ""))))];
}

/** "218" -> [218, 218]; "210-230" / "210..230" / "L210-L230" -> [210, 230]; anything else -> undefined. */
export function parseLineRange(lines: string | undefined): [number, number] | undefined {
  if (!lines) return undefined;
  const m = /(\d+)(?:\s*(?:-|–|\.\.|to)\s*L?(\d+))?/.exec(lines);
  if (!m) return undefined;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  if (!(a > 0) || !(b > 0)) return undefined;
  return a <= b ? [a, b] : [b, a];
}

const MAX_EXCERPT_LINES = 60;
const LINE_MAX = 240;

/** Numbered lines of a file around the cited range (or its head), read from disk so they are real. */
export function excerpt(cwd: string, rel: string, lines: string | undefined, pad: number): string {
  let text: string;
  try {
    text = fs.readFileSync(path.join(cwd, rel), "utf8");
  } catch {
    return "";
  }
  const all = text.split(/\r?\n/);
  const range = parseLineRange(lines);
  let from = 1;
  let to = Math.min(all.length, MAX_EXCERPT_LINES);
  if (range && range[0] <= all.length) {
    from = Math.max(1, range[0] - pad);
    to = Math.min(all.length, range[1] + pad, from + MAX_EXCERPT_LINES - 1);
  }
  const width = String(to).length;
  const out: string[] = [];
  for (let i = from; i <= to; i++) {
    const l = all[i - 1] ?? "";
    out.push(`${String(i).padStart(width)}| ${l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}…` : l}`);
  }
  return out.join("\n");
}

export function renderScoutReport(cwd: string, r: Omit<ScoutReport, "text">, pad: number, maxChars: number): string {
  const head: string[] = ["## Scout findings (a read-only agent looked at the real code; every path below exists, the lines are copied from disk)"];
  if (r.summary) head.push(r.summary.trim());
  if (r.facts.length) head.push(`Facts:\n${r.facts.map((f) => `- ${f.trim()}`).join("\n")}`);
  if (r.answers?.length)
    head.push(`Answers:\n${r.answers.map((a) => `- Q: ${a.question}\n  A: ${a.answer}${a.evidence.length ? ` (evidence: ${a.evidence.join(", ")})` : " (UNVERIFIED: no evidence file exists)"}`).join("\n")}`);
  if (r.missing?.length) head.push(`Searched for and NOT found:\n${r.missing.map((m) => `- ${m.trim()}`).join("\n")}`);
  if (!r.submitted) head.push("(The scout did not finish; these are the files it opened.)");
  let text = head.join("\n\n");
  for (const f of r.keyFiles) {
    const ex = excerpt(cwd, f.path, f.lines, pad);
    const block = `\n\n### ${f.path}${f.lines ? ` (lines ${f.lines})` : ""}: ${f.why.trim()}\n\`\`\`\n${ex}\n\`\`\``;
    if (text.length + block.length > maxChars) {
      const short = `\n\n### ${f.path}${f.lines ? ` (lines ${f.lines})` : ""}: ${f.why.trim()} [excerpt omitted: size limit]`;
      if (text.length + short.length > maxChars) break;
      text += short;
      continue;
    }
    text += block;
  }
  return text;
}
