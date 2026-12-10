import type { Ctx } from "./types.ts";

export function makeTargets(ctx: Ctx): Partial<Record<"build" | "typecheck" | "lint" | "test", string>> {
  const name = ["Makefile", "makefile", "GNUmakefile"].find((f) => ctx.root.has(f));
  if (!name) return {};
  const text = ctx.read(name) ?? "";
  const has = (t: string) => new RegExp(`^${t}\\s*:(?!=)`, "m").test(text);
  const out: Partial<Record<"build" | "typecheck" | "lint" | "test", string>> = {};
  if (has("test")) out.test = "make test";
  if (has("build")) out.build = "make build";
  if (has("lint")) out.lint = "make lint";
  if (has("typecheck")) out.typecheck = "make typecheck";
  return out;
}
