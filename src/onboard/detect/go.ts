import { detectTestCommands } from "../../eval/testcmd.ts";
import type { Ctx, Detected } from "./types.ts";

export function detectGo(ctx: Ctx): Detected | undefined {
  if (!ctx.root.has("go.mod")) return undefined;
  const dt = detectTestCommands(ctx.repo, ctx.ref);
  const out: Detected = {
    stack: "go",
    setupCmd: "go mod download",
    build: "go build ./...",
    typecheck: "go vet ./...",
    test: dt?.stack === "go" ? dt.full : "go test ./...",
    testTargeted: dt?.stack === "go" ? dt.targeted : "go test ./...",
    notes: ["go targeted test run is the whole module (no {files} template)"],
  };
  if (ctx.root.has(".golangci.yml") || ctx.root.has(".golangci.yaml")) out.lint = "golangci-lint run";
  return out;
}
