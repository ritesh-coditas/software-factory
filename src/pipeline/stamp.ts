import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Identifies the exact configuration + prompts a run used, so every attempt can be traced to what produced it. */
export interface RunStamp {
  /** sha256 (12 hex) of the pipeline config + role -> model assignment. */
  configHash: string;
  /** sha256 (12 hex) of the source of every stage file that holds prompts. */
  promptHash: string;
}

const PROMPT_FILES = ["triage.ts", "spec.ts", "testauthor.ts", "plan.ts", "implement.ts", "review.ts", "decompose.ts"];
const HERE = path.dirname(fileURLToPath(import.meta.url));

const short = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);

/** JSON with sorted keys, so the hash does not depend on property order. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export function promptHash(dir: string = HERE, files: string[] = PROMPT_FILES): string {
  const parts: string[] = [];
  for (const f of files) {
    try {
      // normalise line endings so a CRLF checkout hashes like an LF one
      parts.push(`${f}\n${fs.readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n")}`);
    } catch {
      parts.push(`${f}\n(missing)`);
    }
  }
  return short(parts.join("\n--\n"));
}

export function computeStamp(config: unknown, roles?: unknown): RunStamp {
  return { configHash: short(stableJson({ config, roles })), promptHash: promptHash() };
}
