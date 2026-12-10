import { detectTestCommands } from "../../eval/testcmd.ts";
import { asRecord, type Ctx, type Detected, type PackageManager } from "./types.ts";

function detectPackageManager(ctx: Ctx, packageManagerField: unknown): PackageManager {
  if (ctx.root.has("pnpm-lock.yaml")) return "pnpm";
  if (ctx.root.has("yarn.lock")) return "yarn";
  if (ctx.root.has("bun.lock") || ctx.root.has("bun.lockb")) return "bun";
  if (ctx.root.has("package-lock.json") || ctx.root.has("npm-shrinkwrap.json")) return "npm";
  const m = /^(pnpm|yarn|bun|npm)@/.exec(typeof packageManagerField === "string" ? packageManagerField : "");
  if (m) return m[1] as PackageManager;
  // no lockfile and no packageManager field: other manager-specific files still tell us what the project uses
  if (ctx.root.has("pnpm-workspace.yaml")) return "pnpm";
  if (ctx.root.has(".yarnrc.yml") || ctx.root.has(".yarnrc")) return "yarn";
  if (ctx.root.has("bunfig.toml")) return "bun";
  return "npm";
}

/** Rewrite an `npx`/`npm test` based template (from detectTestCommands) for the project's package manager. */
function forPm(template: string, pm: PackageManager): string {
  const exec = { npm: "npx", pnpm: "pnpm exec", yarn: "yarn", bun: "bunx" }[pm];
  return template.replace(/^npx /, `${exec} `).replace(/^npm test\b/, `${pm} test`);
}

/** Yarn 2+ (berry) has `--immutable`; classic yarn 1 has `--frozen-lockfile` (berry rejects that flag). */
function isYarnBerry(ctx: Ctx, packageManagerField: unknown): boolean {
  if (ctx.root.has(".yarnrc.yml")) return true;
  const m = /^yarn@(\d+)/.exec(typeof packageManagerField === "string" ? packageManagerField : "");
  if (m) return Number(m[1]) >= 2;
  return /^__metadata:/m.test(ctx.read("yarn.lock") ?? "");
}

function setupFor(ctx: Ctx, pm: PackageManager, packageManagerField: unknown): string {
  switch (pm) {
    case "pnpm":
      // --frozen-lockfile fails without a lockfile (ERR_PNPM_NO_LOCKFILE in CI), so only use it when one is committed
      return ctx.root.has("pnpm-lock.yaml") ? "pnpm install --frozen-lockfile" : "pnpm install --no-frozen-lockfile";
    case "yarn":
      if (!ctx.root.has("yarn.lock")) return "yarn install";
      return isYarnBerry(ctx, packageManagerField) ? "yarn install --immutable" : "yarn install --frozen-lockfile";
    case "bun":
      return "bun install";
    default:
      return ctx.root.has("package-lock.json") || ctx.root.has("npm-shrinkwrap.json") ? "npm ci" : "npm install";
  }
}

const hasRootFile = (ctx: Ctx, re: RegExp): boolean => [...ctx.root].some((f) => re.test(f));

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
  // a workspace root usually has no dependencies of its own but still needs one install for its packages
  const isWorkspace = pkg.workspaces !== undefined || ctx.root.has("pnpm-workspace.yaml");
  if (Object.keys(deps).length > 0 || isWorkspace) out.setupCmd = setupFor(ctx, pm, pkg.packageManager);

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

  const tc = ["typecheck", "type-check", "check-types", "check:types", "types", "tsc", "tsc:check"].find((n) => scripts[n]);
  if (tc) out.typecheck = runScript(tc);
  else if ("typescript" in deps && (ctx.root.has("tsconfig.json") || ctx.root.has("tsconfig.base.json"))) out.typecheck = forPm("npx tsc --noEmit", pm);

  if (scripts.lint) out.lint = runScript("lint");
  else if ("@biomejs/biome" in deps && (ctx.root.has("biome.json") || ctx.root.has("biome.jsonc"))) out.lint = forPm("npx biome check .", pm);
  else if ("eslint" in deps && hasRootFile(ctx, /^(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.[a-z]+)?)$/)) out.lint = forPm("npx eslint .", pm);
  return out;
}
