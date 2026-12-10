import { detectTestCommands } from "../../eval/testcmd.ts";
import { asRecord, type Ctx, type Detected, type PackageManager } from "./types.ts";

function detectPackageManager(ctx: Ctx, packageManagerField: unknown): PackageManager {
  if (ctx.root.has("pnpm-lock.yaml")) return "pnpm";
  if (ctx.root.has("yarn.lock")) return "yarn";
  if (ctx.root.has("bun.lock") || ctx.root.has("bun.lockb")) return "bun";
  if (ctx.root.has("package-lock.json") || ctx.root.has("npm-shrinkwrap.json")) return "npm";
  const m = /^(pnpm|yarn|bun|npm)@/.exec(typeof packageManagerField === "string" ? packageManagerField : "");
  return (m?.[1] as PackageManager | undefined) ?? "npm";
}

/** Rewrite an `npx`/`npm test` based template (from detectTestCommands) for the project's package manager. */
function forPm(template: string, pm: PackageManager): string {
  const exec = { npm: "npx", pnpm: "pnpm exec", yarn: "yarn", bun: "bunx" }[pm];
  return template.replace(/^npx /, `${exec} `).replace(/^npm test\b/, `${pm} test`);
}

function setupFor(ctx: Ctx, pm: PackageManager): string {
  switch (pm) {
    case "pnpm":
      return "pnpm install --frozen-lockfile";
    case "yarn":
      return ctx.root.has(".yarnrc.yml") ? "yarn install --immutable" : "yarn install --frozen-lockfile";
    case "bun":
      return "bun install";
    default:
      return ctx.root.has("package-lock.json") || ctx.root.has("npm-shrinkwrap.json") ? "npm ci" : "npm install";
  }
}

export function detectNode(ctx: Ctx): Detected | undefined {
  const text = ctx.read("package.json");
  if (text === undefined) return undefined;
  const notes: string[] = [];
  let pkg: Record<string, unknown> = {};
  try {
    pkg = asRecord(JSON.parse(text));
  } catch {
    notes.push("package.json is not valid JSON; node commands could not be derived from it");
  }
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(asRecord(pkg.scripts))) if (typeof v === "string") scripts[k] = v;
  const deps = { ...asRecord(pkg.dependencies), ...asRecord(pkg.devDependencies) };
  const pm = detectPackageManager(ctx, pkg.packageManager);
  const runScript = (name: string) => (name === "test" ? `${pm} test` : `${pm} run ${name}`);

  const out: Detected = { stack: "node", packageManager: pm, notes };
  if (Object.keys(deps).length > 0) out.setupCmd = setupFor(ctx, pm);

  // tests: reuse the eval detector for framework + targeted template
  const stub = /no test specified/i.test(scripts.test ?? "");
  const dt = detectTestCommands(ctx.repo, ctx.ref);
  const nodeDt = dt?.stack.startsWith("node/") && !(stub && dt.stack === "node/npm-test") ? dt : undefined;
  if (nodeDt) {
    out.stack = nodeDt.stack;
    out.test = scripts.test && !stub ? runScript("test") : forPm(nodeDt.full, pm);
    out.testTargeted = forPm(nodeDt.targeted, pm);
    if (nodeDt.note) notes.push(nodeDt.note);
  } else if (stub) {
    notes.push('package.json "test" script is the npm-init placeholder ("no test specified")');
  }

  if (scripts.build) out.build = runScript("build");
  const tc = ["typecheck", "type-check", "check-types", "tsc"].find((n) => scripts[n]);
  if (tc) out.typecheck = runScript(tc);
  else if ("typescript" in deps && ctx.root.has("tsconfig.json")) out.typecheck = forPm("npx tsc --noEmit", pm);
  if (scripts.lint) out.lint = runScript("lint");
  return out;
}
