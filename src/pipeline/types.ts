import type { ZodType } from "zod";
import type { ShellRunner } from "../gates/defs.ts";
import type { ModelsConfig } from "../models/registry.ts";
import type { EventType, RepoConfig, WorkOrder } from "../schemas/index.ts";
import type { Store } from "../store/index.ts";
import type { WorkerResult, WorkerTask } from "../worker/types.ts";
import type { PipelineConfig } from "./config.ts";

/**
 * M3 shared contract. Every stage is `(ctx) => Promise<StageResult>`: it reads the work order + artifacts,
 * does its job (model call / git / gates), writes its artifacts through the store, and returns the machine
 * EVENT that describes what happened. The orchestrator is the only caller of `store.applyTransition`.
 * A stage never throws for an expected failure: every failure maps to an event (tests_invalid, plan_invalid,
 * implementation_failed, escalate, ...). The orchestrator additionally converts a thrown exception into `escalate`.
 */

/* ------------------------------------------------------------------ */
/* Models + usage                                                      */
/* ------------------------------------------------------------------ */

/** A concrete model: `provider` is a key of models.json `providers`, `id` the provider's model id. */
export interface ModelRef {
  provider: string;
  id: string;
}

export interface Usage {
  tokensIn: number;
  tokensOut: number;
  usd: number;
}
export const ZERO_USAGE: Usage = { tokensIn: 0, tokensOut: 0, usd: 0 };
export function addUsage(a: Usage, b: Usage): Usage {
  return { tokensIn: a.tokensIn + b.tokensIn, tokensOut: a.tokensOut + b.tokensOut, usd: a.usd + b.usd };
}

/* ------------------------------------------------------------------ */
/* LLM client (JSON-only stages; NOT pi)                               */
/* ------------------------------------------------------------------ */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type TransportErrorKind = "timeout" | "auth" | "rate_limit" | "server" | "network" | "bad_response";

/** Thrown by a Transport. `message` must never contain an API key. */
export class TransportError extends Error {
  constructor(
    public readonly kind: TransportErrorKind,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "TransportError";
  }
}

export interface ChatRequest {
  /** Base URL of an OpenAI-compatible API (no trailing /chat/completions). */
  baseUrl: string;
  /** Wire format. Absent = OpenAI-compatible /chat/completions. "bedrock-converse-stream" = AWS Bedrock Converse (POST /model/{id}/converse, Bearer = Bedrock API key). */
  api?: "bedrock-converse-stream";
  /** Env var NAME holding the key. The transport reads the key itself; it is never part of a request object that gets logged. */
  apiKeyEnv?: string;
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Ask the provider for JSON mode (response_format json_object). Transports may ignore it. */
  jsonMode?: boolean;
  timeoutMs: number;
}
export interface ChatResponse {
  content: string;
  tokensIn: number;
  tokensOut: number;
}
/** Injectable HTTP layer. Throws TransportError. Tests inject a scripted one (see test/helpers/scriptedTransport.ts). */
export type Transport = (req: ChatRequest) => Promise<ChatResponse>;

export interface JsonCallOptions<T> {
  /** Label for accounting + logs, e.g. "triage", "spec", "review:security". */
  stage: string;
  model: ModelRef;
  /** Tried in order when `model` fails with a transport error (not when it merely returns bad JSON). */
  fallbackModels?: ModelRef[];
  system: string;
  user: string;
  schema: ZodType<T, any, any>;
  /** Compact human-readable description of the JSON shape; included in the prompt so weak models know the exact keys. */
  schemaDescription: string;
  /** Extra repair rounds after the first attempt (invalid JSON / schema failure -> error fed back). Default from PipelineConfig. */
  maxRepairs?: number;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
}

export type JsonErrorKind = "invalid_json" | "schema" | "transport" | "timeout" | "auth" | "rate_limit" | "unknown_model";

export type JsonResult<T> =
  | { ok: true; value: T; usage: Usage; attempts: number; model: string }
  | { ok: false; error: { kind: JsonErrorKind; message: string }; usage: Usage; attempts: number; model: string; lastRaw?: string };

/** Never throws, never logs keys. Usage covers ALL attempts including failed/repair ones. */
export interface LlmClient {
  completeJson<T>(opts: JsonCallOptions<T>): Promise<JsonResult<T>>;
}

/* ------------------------------------------------------------------ */
/* Worker (pi) injection                                               */
/* ------------------------------------------------------------------ */

/** Runs one coding-agent task in `task.cwd`. Default impl wraps runWorker(); tests inject a fake that writes files. */
export type WorkerRunner = (task: WorkerTask, model: ModelRef, opts: { agentDir: string; transcriptPath?: string }) => Promise<WorkerResult>;

/* ------------------------------------------------------------------ */
/* Paths + deps                                                        */
/* ------------------------------------------------------------------ */

export interface Paths {
  dataDir: string;
  /** `<dataDir>/cache` : one clone per repo (`<cacheRoot>/<repoId>`). */
  cacheRoot: string;
  /** `<dataDir>/work` : worktrees `<workRoot>/<woId>/<taskId>/<candId>`. */
  workRoot: string;
  /** `<dataDir>/agent` : isolated pi config dir. */
  agentDir: string;
  /** `<dataDir>/receipts` : `<receiptsDir>/<woId>/receipt.md`. */
  receiptsDir: string;
  /** `<dataDir>/transcripts`. */
  transcriptsDir: string;
}

export interface PipelineDeps {
  store: Store;
  paths: Paths;
  models: ModelsConfig;
  config: PipelineConfig;
  /** Where `config` came from (set by buildDeps; the dashboard uses it to switch presets and models at runtime). */
  configInfo?: { configDir: string; baseFile: string; baseSource: string; source: string };
  llm: LlmClient;
  worker: WorkerRunner;
  /** Runs gate/test/build commands (default: runShell with a scrubbed env). */
  shell: ShellRunner;
  /** Synchronous runner for per-worktree environment setup (default: runShell). Tests inject a fake. */
  setupShell?: (cmd: string, cwd: string, timeoutMs: number, extraEnv?: NodeJS.ProcessEnv) => import("../eval/gitutil.ts").ShellResult;
  now: () => Date;
  log: (msg: string) => void;
  /** Loads the onboarded repo config (default: loadRepoConfig(dataDir, repoId)). Throws if the repo is not onboarded. */
  loadRepo: (repoId: string) => RepoConfig;
}

export interface StageContext {
  deps: PipelineDeps;
  /** Fresh read of the work order at the time the stage starts. */
  wo: WorkOrder;
  repo: RepoConfig;
  /**
   * Aborted when the work order changes underneath the running stage (a follow-up amendment, a cancel). Long stages pass it
   * to worker sessions and check it between candidates; their result is then discarded by the version check anyway.
   */
  signal?: AbortSignal;
}

export interface StageResult {
  type: EventType;
  payload: Record<string, unknown>;
  actor?: "system" | "human" | "model";
  /** Usage of this stage run (also persisted by the stage as attempts via recordUsage). Informational. */
  usage?: Usage;
}

export type Stage = (ctx: StageContext) => Promise<StageResult>;

/* ------------------------------------------------------------------ */
/* Artifact kinds (store.putArtifact / getArtifact)                    */
/* ------------------------------------------------------------------ */

export const ARTIFACT = {
  /** Spec (SpecSchema). New version on every redraft. */
  spec: "spec",
  /** TriageArtifact */
  triage: "triage",
  /** BaseArtifact: pinned base sha of the work order. */
  base: "base",
  /** AcceptanceTestsArtifact */
  acceptanceTests: "acceptance_tests",
  /** Plan (PlanSchema) */
  plan: "plan",
  /** ImplementationLedger: per task winner, updated as tasks complete. */
  ledger: "ledger",
  /** IntegrationArtifact */
  integration: "integration",
  /** ReviewVerdict (aggregated) */
  review: "review",
  /** Receipt (ReceiptSchema) */
  receipt: "receipt",
} as const;

export interface TriageArtifact {
  kind: string;
  size: string;
  route: "single" | "decompose";
  rationale?: string;
}

export interface BaseArtifact {
  baseSha: string;
  defaultBranch: string;
  /** Cache clone path used for this work order. */
  cache: string;
  /**
   * Continuation of another work order: this base is that work order's (unmerged) head, not the default-branch tip.
   * `sha` = the commit we stacked on (delivery replays only our own commits with `rebase --onto <its new head> <sha>`).
   */
  stackedOn?: { woId: string; sha: string; ref: string };
  /** Base sha whose golden environment is reused (stacked bases with unchanged manifests reuse the root base's env). */
  envSha?: string;
}

export interface AcceptanceTestsArtifact {
  /** Repo-relative POSIX paths. Locked: passed as `acceptanceTests` to the scope gate and `protectedFiles` to workers. */
  files: string[];
  /** Command that runs exactly these tests (testTargeted template filled, or the full suite). */
  cmd: string;
  specVersion: number;
  /** Commit on the integration branch that contains the tests. */
  commitSha: string;
  /** Output tail of the red-on-base run (evidence for the receipt). */
  redEvidence: string;
  /** Set when the tests were re-authored for an amendment (delta mode): what changed vs the previous version. */
  /** newFiles = the test files of the ADDED criteria (new files, plus edited mixed files that gained such tests). */
  delta?: { added: string[]; removed: string[]; kept: string[]; deletedFiles: string[]; editedFiles: string[]; newFiles: string[]; redOn: string };
}

export interface LedgerEntry {
  taskId: string;
  /** Winning candidate branch (factory/<wo>/<task>/<cand>). */
  branch: string;
  /** Integration-branch HEAD after merging the winner. */
  mergedSha: string;
  candidateId: string;
  model: string;
  /** How many fix-up rounds (gate-feedback / rework) this task needed. */
  rounds: number;
  /** Existing test files an integration fix-up was allowed to edit (expectations the spec deliberately changes). */
  pinnedTests?: string[];
}
export interface ImplementationLedger {
  entries: LedgerEntry[];
}

export interface IntegrationArtifact {
  branch: string;
  worktree: string;
  baseSha: string;
  headSha: string;
  /** `provider/id` of every model whose patch is on the integration branch (reviewer must be a different family). */
  coderModels: string[];
  /** Gate results of the last integration run. */
  gates: import("../schemas/index.ts").GateResult[];
  passed: boolean;
}

/* ------------------------------------------------------------------ */
/* Orchestrator API (implemented in orchestrator.ts)                   */
/* ------------------------------------------------------------------ */

/** States where the factory waits for a human (the runner stops there). */
export const HUMAN_GATES = ["awaiting_decomposition_approval", "awaiting_spec_approval", "awaiting_merge", "escalated"] as const;

export interface RunOptions {
  /** Lease owner id (default: `pid-<pid>`). */
  owner?: string;
  /** Hard cap on stage dispatches in this call (default 50). */
  maxSteps?: number;
  /** Stop (without running it) when the work order enters this state. */
  stopAt?: string;
  /** Lease TTL ms (default config.lease.ttlMs = 2 min; heartbeat-renewed while a stage runs, so a crashed runner is retaken within about one TTL). */
  leaseTtlMs?: number;
}

export interface RunSummary {
  woId: string;
  /** Why the loop returned. */
  stoppedBecause: "human_gate" | "terminal" | "escalated" | "stop_at" | "max_steps" | "lease_held" | "not_found" | "stopped" | "blocked";
  state: string;
  steps: Array<{ state: string; event: string; ok: boolean }>;
  message?: string;
}
