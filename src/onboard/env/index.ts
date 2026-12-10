import type { DepEnv } from "../../schemas/index.ts";
import { linkNodeModules, nodeEnvProvider, unlinkNodeModules } from "./node.ts";
import { pythonEnvProvider } from "./python.ts";
import type { EnvProvider, ToolSpec } from "./types.ts";

export type { EnvPrepareArgs, EnvProvider, EnvRunner, ToolSpec } from "./types.ts";

/** One provider per stack family. go / rust / make have none: they install into their own per-project caches and need only a preflight. */
export const ENV_PROVIDERS: readonly EnvProvider[] = [nodeEnvProvider, pythonEnvProvider];

export function providerFor(stack: string): EnvProvider | undefined {
  return ENV_PROVIDERS.find((p) => p.handles(stack));
}

/** Host tools a stack needs. Stacks without a provider contribute their toolchain binary only. */
export function toolsFor(stack: string, packageManager?: string): ToolSpec[] {
  const p = providerFor(stack);
  if (p) return p.tools({ stack, packageManager });
  if (stack === "go") return [{ name: "go", check: "go version", hint: "install Go and make sure `go` is on PATH" }];
  if (stack === "rust") return [{ name: "cargo", check: "cargo --version", hint: "install Rust (rustup) and make sure `cargo` is on PATH" }];
  if (stack === "generic/make") return [{ name: "make", check: "make --version", hint: "install GNU make and make sure `make` is on PATH" }];
  return [];
}

/** Layer several environments (root + packages) into one: later vars win, links are concatenated by name. */
export function mergeEnvs(envs: DepEnv[]): DepEnv | undefined {
  if (envs.length === 0) return undefined;
  const links = new Map<string, DepEnv["links"][number]>();
  const vars: Record<string, string> = {};
  const notes: string[] = [];
  for (const e of envs) {
    Object.assign(vars, e.vars);
    for (const l of e.links) links.set(l.name, l);
    notes.push(...e.notes);
  }
  const first = envs[0]!;
  return { kind: [...new Set(envs.map((e) => e.kind))].join("+"), ...(first.dir ? { dir: first.dir } : {}), vars, links: [...links.values()], preparedAt: first.preparedAt, notes };
}

/** Link the repo's prepared dependency directories (node_modules) into a worktree. Never replaces anything that already exists there. */
export const linkEnvIntoWorktree = linkNodeModules;
export const unlinkEnvFromWorktree = unlinkNodeModules;
