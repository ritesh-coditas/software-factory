import { parentPort, workerData } from "node:worker_threads";
import { FloorEngine, type EngineOptions } from "./engine.ts";

/**
 * Worker-thread entry: the reporter lives here, with its own event loop, so the heartbeat keeps its 60 s beat while the
 * factory's main thread is blocked in a long synchronous step (the gate runner uses spawnSync) or an agent is busy.
 * The token never leaves this process: it is handed over in workerData (memory) and never written anywhere.
 */
const opts = workerData as EngineOptions;
const engine = new FloorEngine(opts);
let owning = false;
try {
  owning = engine.start();
} catch (e) {
  engine.sender.log(`reporter failed to start: ${e instanceof Error ? e.message : String(e)}`);
}
parentPort?.postMessage({ kind: "started", owning });
parentPort?.on("message", (m: { kind?: string }) => {
  if (m?.kind === "notify") engine.notify();
  else if (m?.kind === "stop") {
    void engine.stop().finally(() => {
      parentPort?.postMessage({ kind: "stopped" });
      process.exit(0);
    });
  }
});
process.on("uncaughtException", (e) => engine.sender.log(`reporter thread error (continuing): ${e instanceof Error ? e.message : String(e)}`));
process.on("unhandledRejection", (e) => engine.sender.log(`reporter thread rejection (continuing): ${String(e)}`));
