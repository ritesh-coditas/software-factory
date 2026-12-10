import { detectTestCommands } from "../../eval/testcmd.ts";
import type { Ctx, Detected } from "./types.ts";

export function detectRust(ctx: Ctx): Detected | undefined {
  if (!ctx.root.has("Cargo.toml")) return undefined;
  const dt = detectTestCommands(ctx.repo, ctx.ref);
  const out: Detected = {
    stack: "rust",
    build: "cargo build",
    typecheck: "cargo check",
    test: dt?.stack === "rust" ? dt.full : "cargo test",
    testTargeted: dt?.stack === "rust" ? dt.targeted : "cargo test",
    notes: ["cargo targeted test run is the whole crate (no {files} template)"],
  };
  if (ctx.root.has("clippy.toml") || ctx.root.has(".clippy.toml")) out.lint = "cargo clippy";
  return out;
}
