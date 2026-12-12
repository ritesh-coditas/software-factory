// Local mock of the Factory Floor server, run as its OWN process so tests can block the factory's main thread and still
// observe what arrived. Control: POST /_mode {mode, delayMs, failFirst}  | GET /_log | POST /_reset.
// Modes: ok (202), 400, 401, 429, 500, slow (waits delayMs then 202). It validates like the real server: bearer token, JSON,
// type required, stage must be in stages (when known), 32 KB cap.
import http from "node:http";

const TOKEN = process.argv[2] ?? "test-token";
let mode = "ok";
let delayMs = 0;
let failFirst = 0; // answer 503 to the first N event posts, then behave per mode
let stages = null;
const log = [];

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.url === "/_mode") {
      const m = JSON.parse(raw || "{}");
      mode = m.mode ?? mode;
      delayMs = m.delayMs ?? 0;
      failFirst = m.failFirst ?? 0;
      return send(200, { ok: true });
    }
    if (req.url === "/_log") return send(200, log);
    if (req.url === "/_reset") {
      log.length = 0;
      stages = null;
      return send(200, { ok: true });
    }
    if (req.url !== "/v1/events" || req.method !== "POST") return send(404, {});
    const entry = { at: Date.now(), auth: req.headers.authorization, ctype: req.headers["content-type"], bytes: Buffer.byteLength(raw), body: undefined, status: 0 };
    log.push(entry);
    try {
      entry.body = JSON.parse(raw);
    } catch {
      entry.status = 400;
      return send(400, { problems: ["body is not JSON"] });
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return ((entry.status = 401), send(401, { error: "bad token" }));
    if (failFirst > 0) {
      failFirst--;
      return ((entry.status = 503), send(503, { error: "try later" }));
    }
    if (mode === "slow") await new Promise((r) => setTimeout(r, delayMs));
    if (mode === "400") return ((entry.status = 400), send(400, { problems: ["forced 400 for the test"] }));
    if (mode === "401") return ((entry.status = 401), send(401, {}));
    if (mode === "429") return ((entry.status = 429), send(429, {}));
    if (mode === "500") return ((entry.status = 500), send(500, {}));
    const b = entry.body;
    const problems = [];
    if (raw.length > 32768) problems.push("body over 32 KB");
    if (!["pipeline", "heartbeat", "stage_change", "human_intervention", "artifact", "done"].includes(b.type)) problems.push(`bad type ${b.type}`);
    if (b.stages) {
      if (!Array.isArray(b.stages) || b.stages.length < 1 || b.stages.length > 20) problems.push("stages must be 1-20");
      else if (new Set(b.stages.map((s) => s.toLowerCase())).size !== b.stages.length) problems.push("stages repeat");
      else if (b.stages.some((s) => s.length > 30)) problems.push("stage name over 30");
      else stages = b.stages;
    }
    if (b.stage && stages && !stages.map((s) => s.toLowerCase()).includes(String(b.stage).toLowerCase())) problems.push(`stage ${b.stage} not in stages`);
    if (b.status && !["working", "blocked", "waiting_on_human", "done"].includes(b.status)) problems.push(`bad status ${b.status}`);
    if (b.now && b.now.length > 200) problems.push("now over 200");
    if (b.links && Object.keys(b.links).length > 5) problems.push("links over 5");
    entry.valid = problems.length === 0;
    entry.problems = problems;
    if (problems.length) return ((entry.status = 400), send(400, { problems }));
    entry.status = 202;
    return send(202, { ok: true, stage: b.stage, status: b.status, stages });
  });
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`PORT ${server.address().port}\n`));
