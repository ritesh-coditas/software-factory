import fs from "node:fs";
import { loadDotEnv } from "./env.ts";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { candidateKey, fetchCatalog, loadModelsConfig, ModelsConfigSchema, providerKey, type ModelsConfig } from "./models/registry.ts";
import { MOCK_PERSONAS, mockConfig, startMockServer } from "./spike/mock-server.ts";
import { loadCases, saveCases } from "./eval/cases.ts";
import { collectCases, listCandidates, MINE_DEFAULTS } from "./eval/mine.ts";
import { renderEvalMarkdown, summarizeEval } from "./eval/report.ts";
import { DEFAULT_EVAL_BUDGET, runEval, type EvalRecord } from "./eval/run.ts";
import { loadPipelineRecords, writePipelineReport } from "./eval/pipeline-report.ts";
import { fromWorkerRecord, runPipelineEval, type PipelineEvalRecord } from "./eval/pipeline.ts";
import { createTokenBucket } from "./eval/limiter.ts";
import { renderScreenSheet, screenCase } from "./eval/review.ts";
import { freezeHeldout, loadCasesGuarded, splitCases } from "./eval/split.ts";
import { runProbe, type ProbeRecord } from "./spike/probe.ts";
import { renderMarkdown, shortlist, summarize } from "./spike/report.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONFIG = path.join(ROOT, "config", "models.json");

const USAGE = `factory M0 — pi worker + guard + model probe

  npm run models:list [-- --match qwen,glm,kimi]     list live model catalogs (needs API keys)
  npm run probe -- [options]                          run the model x task matrix
  npm run probe:mock                                  verify the harness offline with scripted fake models
  npm run report -- <runDir>                          (re)build report.md + shortlist.json from results.jsonl

M1 eval (replay mined fix commits on any local git repo):
  npm run eval:collect -- --repo <path> [options]     mine + validate cases -> .factory-evals/<repo>.cases.jsonl
  npm run eval:run -- --cases <file...> [options]     run models over the cases with runWorker(), ground-truth judged
  npm run eval:report -- <runDir>                     rebuild eval report.md from results.jsonl

M7 pipeline eval (E0: arm A worker-only, B full pipeline, C oracle tests; judged by withheld tests):
  npm run eval:split -- --cases a.jsonl,b.jsonl --seed <s> --dev-out FILE --heldout-out FILE [--heldout-fraction 0.4]
                                                      deterministic split; the held-out file is frozen with a .sha256 sidecar
  npm run eval:screen -- --cases a.jsonl [--out sheet.md]      sufficiency screen (reads git only; flags unstated test names)
  npm run eval:pipeline -- --cases <dev.jsonl> --approve-host-exec [options]
  npm run eval:pipeline-report -- <runDir> [--arm-a <eval:run results.jsonl>]

eval:pipeline options:
  --arms B,C (B)  --repeats N (1)  --case id1,id2  --out DIR  --config FILE  --pipeline FILE
  --rate-per-min N (20)  global provider rate limiter; concurrency is always 1
  --test-timeout-min N (5)  --keep  keep per-run snapshots
  --approve-host-exec                  REQUIRED: the factory and the judge run repo code on this host (no sandbox)
  --final                              allow the frozen held-out file (M12 only; never while tuning)

eval:collect options:
  --limit N (10)  --scan N (400 commits)  --since "6 months ago"  --ref HEAD
  --test-cmd "..."  --full-cmd "..."   override detected test commands ({files} = hidden test files)
  --setup-cmd "npm ci"                 run in every checkout (slow)   --link-deps   junction source node_modules instead
  --include-features                   also accept small non-fix commits that add tests
  --max-src-files N (4)  --max-src-lines N (200)  --scope dirs|files (dirs)
  --out FILE  --keep  --dry-run        dry-run = static history filter only, runs no code
  --approve-host-exec                  REQUIRED to run anything: mining runs the repo's setup/tests on this host (no sandbox)

eval:run options:
  --cases a.jsonl,b.jsonl   --shortlist <probe shortlist.json> | --models a,b   (default: all in config)
  --repeats N (3)  --concurrency N (2)  --max-turns N (40)  --max-tokens N (1000000)  --timeout-min N (15)
  --case id1,id2  --out DIR  --config FILE  --no-preflight
  --approve-host-exec                  REQUIRED: workers and ground-truth tests run repo code on this host (no sandbox)

probe options:
  --models a,b         only candidates whose provider/id contains a substring
  --tasks x,y          task ids (read_answer, bugfix_paginate, feature_slugify, multifile_discount, blocked_honest)
  --repeats N          repeats per model x task (default 3; use >=3, single runs are noise)
  --concurrency N      parallel runs (default 2)
  --out DIR            output dir (default .factory-runs/<timestamp>)
  --config FILE        models config (default config/models.json)
  --timeout-scale N    multiply each task wall-clock budget (default 1; use 4 for slow hosted endpoints)
  --no-preflight       skip catalog check
`;

async function main() {
  loadDotEnv();
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "models:list":
      return modelsList(rest);
    case "probe":
      return probe(rest);
    case "report":
      return report(rest);
    case "eval:collect":
      return evalCollect(rest);
    case "eval:run":
      return evalRun(rest);
    case "eval:report":
      return evalReport(rest);
    case "eval:split":
      return evalSplit(rest);
    case "eval:screen":
      return evalScreen(rest);
    case "eval:pipeline":
      return evalPipeline(rest);
    case "eval:pipeline-report":
      return evalPipelineReport(rest);
    default:
      console.log(USAGE);
      process.exit(cmd ? 1 : 0);
  }
}

async function modelsList(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { match: { type: "string" }, config: { type: "string" } } });
  const cfg = loadModelsConfig(values.config ?? DEFAULT_CONFIG);
  const patterns = (values.match ?? "coder,qwen,glm,kimi,deepseek,devstral,nemotron,minimax,gpt-oss").split(",").map((s) => s.trim().toLowerCase());
  for (const [name, p] of Object.entries(cfg.providers)) {
    if (!providerKey(p)) {
      console.log(`\n[${name}] skipped: ${p.apiKeyEnv} not set`);
      continue;
    }
    try {
      const ids = await fetchCatalog(p, process.env, AbortSignal.timeout(30_000));
      const hits = ids.filter((id) => patterns.some((pt) => id.toLowerCase().includes(pt)));
      console.log(`\n[${name}] ${ids.length} models, ${hits.length} match [${patterns.join(", ")}]`);
      for (const id of hits) console.log(`  ${id}`);
      const missing = cfg.candidates.filter((c) => c.provider === name && !ids.includes(c.id));
      if (missing.length) console.log(`  -- configured but NOT in catalog: ${missing.map((m) => m.id).join(", ")}`);
    } catch (e) {
      console.log(`\n[${name}] error: ${e instanceof Error ? e.message : e}`);
    }
  }
}

async function probe(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      mock: { type: "boolean", default: false },
      models: { type: "string" },
      tasks: { type: "string" },
      repeats: { type: "string" },
      concurrency: { type: "string" },
      out: { type: "string" },
      config: { type: "string" },
      "no-preflight": { type: "boolean", default: false },
      "timeout-scale": { type: "string" },
    },
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.resolve(values.out ?? path.join(ROOT, ".factory-runs", values.mock ? `mock-${stamp}` : stamp));
  const csv = (s?: string) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);

  let cfg: ModelsConfig;
  let mock: Awaited<ReturnType<typeof startMockServer>> | undefined;
  if (values.mock) {
    mock = await startMockServer();
    cfg = ModelsConfigSchema.parse(mockConfig(mock.url, MOCK_PERSONAS));
    console.log(`mock provider at ${mock.url}`);
  } else {
    cfg = loadModelsConfig(values.config ?? DEFAULT_CONFIG);
  }

  try {
    const out = await runProbe({
      cfg,
      outDir,
      models: csv(values.models),
      taskIds: csv(values.tasks),
      repeats: Number(values.repeats ?? (values.mock ? 1 : 3)),
      concurrency: Number(values.concurrency ?? 2),
      skipPreflight: values.mock || values["no-preflight"],
      timeoutScale: Number(values["timeout-scale"] ?? 1),
      onProgress: (l) => console.log(l),
    });
    writeReport(outDir, out.records, out.skipped, { mode: values.mock ? "mock (scripted fake models — NOT a real evaluation)" : "live", date: new Date().toISOString() });
    console.log(`\nreport: ${path.join(outDir, "report.md")}`);
  } finally {
    await mock?.close();
  }
}

async function evalCollect(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string" },
      limit: { type: "string" },
      scan: { type: "string" },
      since: { type: "string" },
      ref: { type: "string" },
      "test-cmd": { type: "string" },
      "full-cmd": { type: "string" },
      "setup-cmd": { type: "string" },
      "link-deps": { type: "boolean", default: false },
      "include-features": { type: "boolean", default: false },
      "max-src-files": { type: "string" },
      "max-src-lines": { type: "string" },
      scope: { type: "string" },
      out: { type: "string" },
      keep: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "approve-host-exec": { type: "boolean", default: false },
    },
  });
  if (!values.repo) {
    console.log(USAGE);
    process.exit(1);
  }
  const repo = path.resolve(values.repo);
  if (values.scope && values.scope !== "dirs" && values.scope !== "files") throw new Error("--scope must be dirs|files");
  const base = {
    repo,
    ref: values.ref,
    since: values.since,
    scan: Number(values.scan ?? MINE_DEFAULTS.scan),
    maxSrcFiles: Number(values["max-src-files"] ?? MINE_DEFAULTS.maxSrcFiles),
    maxSrcLines: Number(values["max-src-lines"] ?? MINE_DEFAULTS.maxSrcLines),
    includeFeatures: values["include-features"],
  };
  if (values["dry-run"]) {
    const { candidates, rejected } = listCandidates(base);
    console.log(`${candidates.length} candidates pass static filters, ${rejected.length} rejected (no code was run)`);
    for (const c of candidates.slice(0, 40)) console.log(`  ${c.sha.slice(0, 8)} src=${c.srcFiles.length}f/${c.srcLines}l tests=${c.hiddenTests.length}  ${c.subject.slice(0, 80)}`);
    const reasons: Record<string, number> = {};
    for (const r of rejected) reasons[r.reason.replace(/\(.*?\)/g, "").trim()] = (reasons[r.reason.replace(/\(.*?\)/g, "").trim()] ?? 0) + 1;
    console.log("rejection reasons:", reasons);
    return;
  }
  const res = await collectCases({
    ...base,
    limit: Number(values.limit ?? MINE_DEFAULTS.limit),
    testCmd: values["test-cmd"],
    fullCmd: values["full-cmd"],
    setupCmd: values["setup-cmd"],
    linkDeps: values["link-deps"],
    scope: (values.scope as "dirs" | "files" | undefined) ?? MINE_DEFAULTS.scope,
    approveHostExec: values["approve-host-exec"],
    keepWork: values.keep,
    onProgress: (l) => console.log(l),
  });
  const out = path.resolve(values.out ?? path.join(ROOT, ".factory-evals", `${path.basename(repo)}.cases.jsonl`));
  saveCases(out, res.cases);
  console.log(`\n${res.cases.length} validated case(s) -> ${out}`);
  if (res.cases.length < Number(values.limit ?? MINE_DEFAULTS.limit)) {
    console.log(`only ${res.cases.length} of the requested ${values.limit ?? MINE_DEFAULTS.limit}. Widen with --scan / --include-features / --max-src-lines, or pass --test-cmd if detection picked the wrong command.`);
  }
}

async function evalRun(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      cases: { type: "string" },
      shortlist: { type: "string" },
      models: { type: "string" },
      case: { type: "string" },
      repeats: { type: "string" },
      concurrency: { type: "string" },
      "max-turns": { type: "string" },
      "max-tokens": { type: "string" },
      "timeout-min": { type: "string" },
      out: { type: "string" },
      config: { type: "string" },
      "no-preflight": { type: "boolean", default: false },
      "approve-host-exec": { type: "boolean", default: false },
    },
  });
  if (!values.cases) {
    console.log(USAGE);
    process.exit(1);
  }
  const csv = (s?: string) => (s ? s.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
  let cases = loadCases(...values.cases.split(",").map((f) => path.resolve(f.trim())));
  const only = csv(values.case);
  if (only) cases = cases.filter((c) => only.some((o) => c.id.includes(o)));
  let models = csv(values.models);
  if (values.shortlist) {
    const sl = JSON.parse(fs.readFileSync(path.resolve(values.shortlist), "utf8")) as { coders?: string[] };
    models = sl.coders;
    if (!models?.length) throw new Error(`${values.shortlist} has no coders (M0 found no eligible model)`);
  }
  const cfg = loadModelsConfig(values.config ?? DEFAULT_CONFIG);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.resolve(values.out ?? path.join(ROOT, ".factory-runs", `eval-${stamp}`));
  const repeats = Number(values.repeats ?? 3);
  const budget = {
    maxTurns: Number(values["max-turns"] ?? DEFAULT_EVAL_BUDGET.maxTurns),
    maxTokens: Number(values["max-tokens"] ?? DEFAULT_EVAL_BUDGET.maxTokens),
    timeoutMs: Number(values["timeout-min"] ?? DEFAULT_EVAL_BUDGET.timeoutMs / 60_000) * 60_000,
  };
  console.log(`${cases.length} case(s) x ${repeats} repeat(s); models: ${models?.join(", ") ?? "all in config"}`);
  const out = await runEval({
    cases,
    cfg,
    outDir,
    models,
    repeats,
    concurrency: Number(values.concurrency ?? 2),
    budget,
    skipPreflight: values["no-preflight"],
    approveHostExec: values["approve-host-exec"],
    onProgress: (l) => console.log(l),
  });
  writeEvalReport(outDir, out.records, out.skipped, { date: new Date().toISOString(), cases: cases.map((c) => c.id).join(", ") });
  console.log(`\nreport: ${path.join(outDir, "report.md")}`);
}

function evalSplit(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { cases: { type: "string" }, seed: { type: "string" }, "dev-out": { type: "string" }, "heldout-out": { type: "string" }, "heldout-fraction": { type: "string" } } });
  if (!values.cases || !values.seed || !values["dev-out"] || !values["heldout-out"]) {
    console.log(USAGE);
    process.exit(1);
  }
  const cases = loadCases(...values.cases.split(",").map((f) => path.resolve(f.trim())));
  const { dev, heldout } = splitCases(cases, { heldoutFraction: Number(values["heldout-fraction"] ?? 0.4), seed: values.seed });
  const frozen = freezeHeldout(path.resolve(values["heldout-out"]), heldout);
  saveCases(path.resolve(values["dev-out"]), dev);
  console.log(`dev: ${dev.length} case(s) -> ${values["dev-out"]}
held-out: ${heldout.length} case(s) -> ${frozen.file}
sha256: ${frozen.sha256} (${frozen.hashFile})
The held-out file is frozen: eval:pipeline refuses it unless --final.`);
}

function evalScreen(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { cases: { type: "string" }, out: { type: "string" } } });
  if (!values.cases) {
    console.log(USAGE);
    process.exit(1);
  }
  const cases = loadCases(...values.cases.split(",").map((f) => path.resolve(f.trim())));
  const findings = cases.map((c) => screenCase(c));
  const sheet = renderScreenSheet(cases, findings);
  if (values.out) fs.writeFileSync(path.resolve(values.out), sheet);
  console.log(sheet);
}

async function evalPipeline(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      cases: { type: "string" },
      arms: { type: "string" },
      repeats: { type: "string" },
      case: { type: "string" },
      out: { type: "string" },
      config: { type: "string" },
      pipeline: { type: "string" },
      "rate-per-min": { type: "string" },
      "test-timeout-min": { type: "string" },
      keep: { type: "boolean", default: false },
      "approve-host-exec": { type: "boolean", default: false },
      final: { type: "boolean", default: false },
    },
  });
  if (!values.cases) {
    console.log(USAGE);
    process.exit(1);
  }
  const arms = (values.arms ?? "B").split(",").map((a) => a.trim().toUpperCase());
  if (!arms.length || arms.some((a) => a !== "B" && a !== "C")) throw new Error("--arms takes B and/or C (arm A is `eval:run`; pass its results.jsonl to eval:pipeline-report --arm-a)");
  let cases = loadCasesGuarded(values.cases.split(",").map((f) => path.resolve(f.trim())), { allowHeldout: values.final });
  const only = values.case?.split(",").map((s) => s.trim()).filter(Boolean);
  if (only?.length) cases = cases.filter((c) => only.some((o) => c.id.includes(o)));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = path.resolve(values.out ?? path.join(ROOT, ".factory-runs", `pipeline-${stamp}`));
  const { buildDeps } = await import("./pipeline/deps.ts");
  const deps = await buildDeps({ dataDir: path.join(outDir, "data"), ...(values.config ? { modelsFile: path.resolve(values.config) } : {}), ...(values.pipeline ? { pipelineFile: path.resolve(values.pipeline) } : {}) });
  const limiter = createTokenBucket({ perMinute: Number(values["rate-per-min"] ?? 20), burst: 1 });
  console.log(`${cases.length} case(s) x arms ${arms.join(",")} x ${values.repeats ?? 1} repeat(s), concurrency 1, <= ${values["rate-per-min"] ?? 20} model calls/min; stamp ${deps.stamp?.configHash}/${deps.stamp?.promptHash}`);
  const out = await runPipelineEval({
    cases,
    arms: arms as Array<"B" | "C">,
    repeats: Number(values.repeats ?? 1),
    outDir,
    deps,
    approveHostExec: values["approve-host-exec"],
    limiter,
    testTimeoutMs: Number(values["test-timeout-min"] ?? 5) * 60_000,
    keepWork: values.keep,
    onProgress: (l) => console.log(l),
  });
  console.log(`
valid runs: ${Math.round(out.validRate * 100)}%
report: ${writePipelineReport(outDir, out.records, { date: new Date().toISOString() })}`);
  deps.store.close();
}

function evalPipelineReport(argv: string[]) {
  const { values, positionals } = parseArgs({ args: argv, options: { "arm-a": { type: "string" } }, allowPositionals: true });
  const dir = positionals[0];
  if (!dir) {
    console.log(USAGE);
    process.exit(1);
  }
  const d = path.resolve(dir);
  const records: PipelineEvalRecord[] = loadPipelineRecords(path.join(d, "pipeline-results.jsonl"));
  if (values["arm-a"]) {
    const a = fs.readFileSync(path.resolve(values["arm-a"]), "utf8").split("\n").filter(Boolean).map((l) => fromWorkerRecord(JSON.parse(l) as EvalRecord));
    records.push(...a);
  }
  const file = writePipelineReport(d, records, { date: new Date().toISOString() });
  console.log(fs.readFileSync(file, "utf8"));
}

function evalReport(argv: string[]) {
  const dir = argv[0];
  if (!dir) {
    console.log(USAGE);
    process.exit(1);
  }
  const d = path.resolve(dir);
  const records = fs.readFileSync(path.join(d, "results.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as EvalRecord);
  writeEvalReport(d, records, [], { rebuilt: new Date().toISOString() });
  console.log(fs.readFileSync(path.join(d, "report.md"), "utf8"));
}

function writeEvalReport(outDir: string, records: EvalRecord[], skipped: Parameters<typeof renderEvalMarkdown>[0]["skipped"], meta: Record<string, string>) {
  const summaries = summarizeEval(records);
  fs.writeFileSync(path.join(outDir, "report.md"), renderEvalMarkdown({ records, summaries, skipped, meta: { runs: String(records.length), ...meta } }));
  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summaries, null, 2));
  console.log(`\n${summaries.map((s) => `${s.model}  pass@1 ${Math.round(s.pass1 * 100)}% (${Math.round(s.pass1CI[0] * 100)}–${Math.round(s.pass1CI[1] * 100)})  any-of-N ${s.solvedCases.length}/${s.cases}`).join("\n")}`);
}

function report(argv: string[]) {
  const dir = argv[0];
  if (!dir) {
    console.log(USAGE);
    process.exit(1);
  }
  const file = path.join(path.resolve(dir), "results.jsonl");
  const records = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ProbeRecord);
  writeReport(path.resolve(dir), records, [], { rebuilt: new Date().toISOString() });
  console.log(fs.readFileSync(path.join(path.resolve(dir), "report.md"), "utf8"));
}

function writeReport(outDir: string, records: ProbeRecord[], skipped: Parameters<typeof renderMarkdown>[0]["skipped"], meta: Record<string, string>) {
  const summaries = summarize(records);
  const sl = shortlist(summaries);
  fs.writeFileSync(path.join(outDir, "report.md"), renderMarkdown({ summaries, shortlist: sl, skipped, meta: { runs: String(records.length), ...meta } }));
  fs.writeFileSync(path.join(outDir, "shortlist.json"), JSON.stringify({ ...sl, summaries }, null, 2));
  console.log(`\n${summaries.map((s) => `${s.eligible ? "✔" : "✘"} ${s.model}  pass ${Math.round(s.passRate * 100)}%  submit ${Math.round(s.submitRate * 100)}%`).join("\n")}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
void candidateKey;
