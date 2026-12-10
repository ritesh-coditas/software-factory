import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { linkNodeModules, nodeEnvProvider, unlinkNodeModules } from "../src/onboard/env/node.ts";
import type { EnvPrepareArgs, EnvRunner } from "../src/onboard/env/types.ts";
import { detectStack } from "../src/onboard/detect/index.ts";
import { buildRepo } from "./eval-fixture.ts";

// the dir name deliberately contains spaces (this machine's real paths do)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory stack node "));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
let counter = 0;
const fresh = (name: string): string => {
  const d = path.join(tmp, `${name}${++counter}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

const pkg = (o: Record<string, unknown>) => JSON.stringify({ name: "x", ...o }, null, 2) + "\n";

/* ------------------------------------------------------------------ detection from file-list fixtures */

function detect(files: Record<string, string>) {
  const dir = path.join(fresh("repo"), "client repo");
  buildRepo(dir, [{ msg: "init", files }]);
  return detectStack(dir, "HEAD");
}

describe("node detection: package managers", () => {
  it("npm: lockfile -> npm ci; no lockfile -> npm install; no deps -> no setup", () => {
    const withLock = detect({ "package.json": pkg({ devDependencies: { mocha: "^10" }, scripts: { test: "mocha" } }), "package-lock.json": "{}", "test/a.spec.js": "" });
    expect(withLock).toMatchObject({ stack: "node/mocha", packageManager: "npm", setupCmd: "npm ci", test: "npm test", testTargeted: "npx mocha {files}" });
    const noLock = detect({ "package.json": pkg({ dependencies: { left: "1" }, scripts: { test: "node --test" } }), "test/a.test.js": "" });
    expect(noLock).toMatchObject({ packageManager: "npm", setupCmd: "npm install" });
    const noDeps = detect({ "package.json": pkg({ scripts: { test: "node --test" } }), "test/a.test.js": "" });
    expect(noDeps.setupCmd).toBeUndefined();
    expect(noDeps).toMatchObject({ stack: "node/node:test", testTargeted: "node --test {files}" });
  });

  it("pnpm: frozen lockfile with a lockfile, --no-frozen-lockfile without; vitest targeted run via pnpm exec", () => {
    const withLock = detect({ "package.json": pkg({ devDependencies: { vitest: "^1" }, scripts: { test: "vitest run" } }), "pnpm-lock.yaml": "lockfileVersion: 9\n", "a.test.ts": "" });
    expect(withLock).toMatchObject({ stack: "node/vitest", packageManager: "pnpm", setupCmd: "pnpm install --frozen-lockfile", test: "pnpm test", testTargeted: "pnpm exec vitest run {files}" });
    const field = detect({ "package.json": pkg({ packageManager: "pnpm@9.1.0", devDependencies: { vitest: "^1" }, scripts: { test: "vitest run" } }), "a.test.ts": "" });
    expect(field).toMatchObject({ packageManager: "pnpm", setupCmd: "pnpm install --no-frozen-lockfile" });
  });

  it("yarn: classic uses --frozen-lockfile, berry (.yarnrc.yml / yarn@4 / __metadata) uses --immutable", () => {
    const base = { devDependencies: { jest: "^29" }, scripts: { test: "jest" } };
    const classic = detect({ "package.json": pkg(base), "yarn.lock": "# yarn lockfile v1\n", "a.test.js": "" });
    expect(classic).toMatchObject({ stack: "node/jest", packageManager: "yarn", setupCmd: "yarn install --frozen-lockfile", testTargeted: "yarn jest {files}" });
    expect(detect({ "package.json": pkg(base), "yarn.lock": "", ".yarnrc.yml": "nodeLinker: node-modules\n", "a.test.js": "" }).setupCmd).toBe("yarn install --immutable");
    expect(detect({ "package.json": pkg({ ...base, packageManager: "yarn@4.1.0" }), "yarn.lock": "", "a.test.js": "" }).setupCmd).toBe("yarn install --immutable");
    expect(detect({ "package.json": pkg(base), "yarn.lock": "__metadata:\n  version: 8\n", "a.test.js": "" }).setupCmd).toBe("yarn install --immutable");
    expect(detect({ "package.json": pkg({ ...base, packageManager: "yarn@4.1.0" }), "a.test.js": "" }).setupCmd).toBe("yarn install");
  });

  it("bun: bun.lock / bun.lockb; targeted jest run goes through bunx", () => {
    const a = detect({ "package.json": pkg({ devDependencies: { jest: "^29" }, scripts: { test: "jest" } }), "bun.lock": "", "a.test.js": "" });
    expect(a).toMatchObject({ packageManager: "bun", setupCmd: "bun install", testTargeted: "bunx jest {files}" });
    expect(detect({ "package.json": pkg({ dependencies: { left: "1" } }), "bun.lockb": "" }).packageManager).toBe("bun");
  });

  it("workspace roots with no dependencies of their own still get one install", () => {
    const ws = detect({ "package.json": pkg({ workspaces: ["packages/*"], scripts: { test: "node --test" } }), "package-lock.json": "{}", "packages/a/package.json": pkg({ name: "a" }) });
    expect(ws.setupCmd).toBe("npm ci");
    const pnpmWs = detect({ "package.json": pkg({ scripts: { test: "node --test" } }), "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n", "pnpm-lock.yaml": "" });
    expect(pnpmWs).toMatchObject({ packageManager: "pnpm", setupCmd: "pnpm install --frozen-lockfile" });
  });
});

describe("node detection: test runners", () => {
  it.each([
    ["vitest", { devDependencies: { vitest: "^1" }, scripts: { test: "vitest run" } }, "node/vitest", "npx vitest run {files}"],
    ["jest", { devDependencies: { jest: "^29" }, scripts: { test: "jest --ci" } }, "node/jest", "npx jest {files}"],
    ["mocha", { devDependencies: { mocha: "^10" }, scripts: { test: "mocha" } }, "node/mocha", "npx mocha {files}"],
    ["node:test", { scripts: { test: "node --test" } }, "node/node:test", "node --test {files}"],
    ["node:test with flags", { scripts: { test: "node --experimental-test-coverage --test test/" } }, "node/node:test", "node --test {files}"],
  ] as const)("%s", (_n, p, stack, targeted) => {
    const d = detect({ "package.json": pkg(p), "test/a.test.js": "" });
    expect(d.stack).toBe(stack);
    expect(d.testTargeted).toBe(targeted);
    expect(d.test).toBe("npm test");
  });

  it("an npm-init placeholder test script is not a runner", () => {
    const d = detect({ "package.json": pkg({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
    expect(d.stack).toBe("node");
    expect(d.test).toBeUndefined();
  });
});

describe("node detection: typecheck, lint, build", () => {
  it("scripts win; names typecheck/type-check/check-types/check:types/tsc are recognised", () => {
    for (const name of ["typecheck", "type-check", "check-types", "check:types", "tsc"]) {
      const d = detect({ "package.json": pkg({ scripts: { test: "node --test", [name]: "tsc --noEmit", lint: "eslint .", build: "tsc -p ." } }) });
      expect(d.typecheck).toBe(`npm run ${name}`);
      expect(d.lint).toBe("npm run lint");
      expect(d.build).toBe("npm run build");
    }
  });

  it("typescript + tsconfig without a script -> npx tsc --noEmit (via the package manager's exec)", () => {
    const f = { devDependencies: { typescript: "^5" }, scripts: { test: "node --test" } };
    expect(detect({ "package.json": pkg(f), "tsconfig.json": "{}" }).typecheck).toBe("npx tsc --noEmit");
    expect(detect({ "package.json": pkg(f), "tsconfig.json": "{}", "pnpm-lock.yaml": "" }).typecheck).toBe("pnpm exec tsc --noEmit");
    expect(detect({ "package.json": pkg(f), "tsconfig.json": "{}", "yarn.lock": "" }).typecheck).toBe("yarn tsc --noEmit");
    expect(detect({ "package.json": pkg(f), "tsconfig.json": "{}", "bun.lock": "" }).typecheck).toBe("bunx tsc --noEmit");
    // typescript without a tsconfig: nothing to claim
    expect(detect({ "package.json": pkg(f) }).typecheck).toBeUndefined();
  });

  it("lint without a script: eslint config / biome config + the dependency; otherwise none", () => {
    const eslint = detect({ "package.json": pkg({ devDependencies: { eslint: "^9" } }), "eslint.config.js": "export default [];\n" });
    expect(eslint.lint).toBe("npx eslint .");
    expect(detect({ "package.json": pkg({ devDependencies: { eslint: "^8" } }), ".eslintrc.json": "{}" }).lint).toBe("npx eslint .");
    expect(detect({ "package.json": pkg({ devDependencies: { "@biomejs/biome": "^1" } }), "biome.json": "{}" }).lint).toBe("npx biome check .");
    expect(detect({ "package.json": pkg({ devDependencies: { eslint: "^9" } }) }).lint).toBeUndefined();
    expect(detect({ "package.json": pkg({ scripts: { test: "node --test" } }), "eslint.config.js": "" }).lint).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ env provider with a scripted runner */

interface Call {
  cmd: string;
  cwd: string;
  env: Record<string, string> | undefined;
}

/** Scripted installer: records every call and (unless told to fail) creates `node_modules/<dep>/index.js` in cwd like a real install would. */
function scripted(opts: { fail?: RegExp; failTail?: string; throws?: boolean } = {}) {
  const calls: Call[] = [];
  const run: EnvRunner = (cmd, cwd, _t, env) => {
    calls.push({ cmd, cwd, env });
    if (opts.throws) throw new Error("spawn exploded");
    if (opts.fail?.test(cmd)) return { code: 1, timedOut: false, tail: opts.failTail ?? "npm error code E404\nnpm error 404 Not Found", ms: 1 };
    fs.mkdirSync(path.join(cwd, "node_modules", "left"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "node_modules", "left", "index.js"), "module.exports = 1;\n");
    return { code: 0, timedOut: false, tail: "added 1 package", ms: 1 };
  };
  return { run, calls };
}

function source(files: Record<string, string>): string {
  const d = fresh("src");
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), c);
  }
  return d;
}

function args(over: Partial<EnvPrepareArgs> & { dir: string; dataDir: string; run: EnvRunner }): EnvPrepareArgs {
  return { repoId: "r1", relDir: "", stack: "node/vitest", timeoutMs: 1000, ...over };
}

const DEPS = { dependencies: { left: "1.0.0" } };
const inside = (p: string, root: string) => path.relative(root, p) !== "" && !path.relative(root, p).startsWith("..") && !path.isAbsolute(path.relative(root, p));

describe("nodeEnvProvider", () => {
  it("handles node and node/*, and reports node + the package manager as tools", () => {
    expect(nodeEnvProvider.handles("node")).toBe(true);
    expect(nodeEnvProvider.handles("node/vitest")).toBe(true);
    expect(nodeEnvProvider.handles("node/node:test")).toBe(true);
    expect(nodeEnvProvider.handles("python/pytest")).toBe(false);
    expect(nodeEnvProvider.handles("nodejs")).toBe(false);
    const t = nodeEnvProvider.tools({ stack: "node/vitest", packageManager: "pnpm" });
    expect(t.map((x) => x.name)).toEqual(["node", "pnpm"]);
    expect(t[1]).toMatchObject({ check: "pnpm --version" });
    expect(t.every((x) => x.hint.length > 10)).toBe(true);
    expect(nodeEnvProvider.tools({ stack: "node" }).map((x) => x.name)).toEqual(["node", "npm"]);
    expect(nodeEnvProvider.tools({ stack: "node", packageManager: "bun" })[1]!.check).toBe("bun --version");
  });

  it("installs once into <dataDir>/repos/<id>/deps/root, caches under <dataDir>/cache, links node_modules", async () => {
    const dataDir = fresh("data");
    const dir = source({ "package.json": pkg(DEPS), "package-lock.json": "{}", ".npmrc": "save-exact=true\n", "src/index.js": "SECRET SOURCE" });
    const { run, calls } = scripted();
    const env = await nodeEnvProvider.prepare(args({ dir, dataDir, run, packageManager: "npm", setupCmd: "npm ci" }));
    const depsDir = path.join(dataDir, "repos", "r1", "deps", "root");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cwd).toBe(depsDir);
    expect(calls[0]!.cmd).toMatch(/^npm ci /);
    expect(env.kind).toBe("node");
    expect(env.dir).toBe(depsDir);
    expect(env.links).toEqual([{ name: "node_modules", target: path.join(depsDir, "node_modules") }]);
    expect(fs.existsSync(path.join(depsDir, "node_modules", "left", "index.js"))).toBe(true);
    // only manifests + lockfile + config were staged, never the sources
    expect(fs.readdirSync(depsDir).sort()).toEqual([".factory-lock-hash", ".npmrc", "node_modules", "package-lock.json", "package.json"]);
    // cache locations: env vars AND flags (runShell scrubs NPM_* env vars, so the flag is what actually works)
    const cache = path.join(dataDir, "cache");
    expect(env.vars.npm_config_cache).toBe(path.join(cache, "npm"));
    expect(inside(env.vars.npm_config_cache!, cache)).toBe(true);
    expect(calls[0]!.env).toMatchObject({ npm_config_cache: path.join(cache, "npm") });
    expect(calls[0]!.cmd).toContain(`--cache "${path.join(cache, "npm")}"`);
    expect(env.preparedAt).toMatch(/^\d{4}-/);
    expect(env.notes.join("\n")).toContain("installed");
  });

  it("uses the frozen/ci variant when a lockfile exists and a plain install when not, per package manager", async () => {
    const cases: [string, Record<string, string>, RegExp, Record<string, RegExp>][] = [
      ["npm", { "package-lock.json": "{}" }, /^npm ci /, { npm_config_cache: /cache[\\/]npm$/ }],
      ["npm", {}, /^npm install /, {}],
      ["pnpm", { "pnpm-lock.yaml": "" }, /^pnpm install --frozen-lockfile --store-dir ".*pnpm-store"/, { npm_config_store_dir: /pnpm-store$/ }],
      ["pnpm", {}, /^pnpm install --no-frozen-lockfile /, {}],
      ["yarn", { "yarn.lock": "# yarn lockfile v1\n" }, /^yarn install --frozen-lockfile --cache-folder ".*cache[\\/]yarn"/, { YARN_CACHE_FOLDER: /cache[\\/]yarn$/ }],
      ["yarn", { "yarn.lock": "", ".yarnrc.yml": "x: 1\n" }, /^yarn install --immutable$/, { YARN_NODE_LINKER: /^node-modules$/, YARN_ENABLE_GLOBAL_CACHE: /^false$/, YARN_CACHE_FOLDER: /cache[\\/]yarn$/ }],
      ["bun", { "bun.lock": "" }, /^bun install --frozen-lockfile --cache-dir ".*cache[\\/]bun"/, { BUN_INSTALL_CACHE_DIR: /cache[\\/]bun$/ }],
      ["bun", {}, /^bun install --cache-dir /, {}],
    ];
    for (const [pm, lock, cmdRe, vars] of cases) {
      const dataDir = fresh("data");
      const dir = source({ "package.json": pkg(DEPS), ...lock });
      const { run, calls } = scripted();
      const env = await nodeEnvProvider.prepare(args({ dir, dataDir, run, packageManager: pm }));
      expect(calls[0]!.cmd, `${pm} ${Object.keys(lock)}`).toMatch(cmdRe);
      for (const [k, re] of Object.entries(vars)) expect(env.vars[k], `${pm} ${k}`).toMatch(re);
      for (const v of Object.values(env.vars)) if (path.isAbsolute(v)) expect(inside(v, dataDir), `${pm} var ${v} must be inside dataDir`).toBe(true);
      if (Object.keys(lock).length === 0) expect(env.notes.join("\n")).toMatch(/no \w+ lockfile/);
    }
  });

  it("names the deps dir after the package dir and links <relDir>/node_modules", async () => {
    const dataDir = fresh("data");
    const dir = source({ "package.json": pkg(DEPS), "package-lock.json": "{}" });
    const { run, calls } = scripted();
    const env = await nodeEnvProvider.prepare(args({ dir, dataDir, run, relDir: "packages/web app", packageManager: "npm" }));
    const depsDir = path.join(dataDir, "repos", "r1", "deps", "packages__web_app");
    expect(calls[0]!.cwd).toBe(depsDir);
    expect(env.links).toEqual([{ name: "packages/web app/node_modules", target: path.join(depsDir, "node_modules") }]);
  });

  it("skips the install (empty DepEnv with a note) when the project has no dependencies", async () => {
    const dataDir = fresh("data");
    const { run, calls } = scripted();
    const noDeps: Record<string, string>[] = [{ "package.json": pkg({ scripts: { test: "node --test" } }) }, { "package.json": pkg({ dependencies: {}, devDependencies: {} }) }, {}];
    for (const files of noDeps) {
      const env = await nodeEnvProvider.prepare(args({ dir: source(files), dataDir, run }));
      expect(env.links).toEqual([]);
      expect(env.vars).toEqual({});
      expect(env.notes.length).toBeGreaterThan(0);
    }
    expect(calls).toHaveLength(0);
    expect(fs.existsSync(path.join(dataDir, "repos"))).toBe(false);
  });

  it("is idempotent: unchanged lockfile + existing node_modules -> no second install; changed lockfile -> reinstall from a clean node_modules", async () => {
    const dataDir = fresh("data");
    const dir = source({ "package.json": pkg(DEPS), "package-lock.json": '{"v":1}' });
    const { run, calls } = scripted();
    const a = args({ dir, dataDir, run, packageManager: "npm" });
    const first = await nodeEnvProvider.prepare(a);
    const second = await nodeEnvProvider.prepare(a);
    expect(calls).toHaveLength(1);
    expect(second.links).toEqual(first.links);
    expect(second.vars).toEqual(first.vars);
    expect(second.notes.join("\n")).toMatch(/unchanged/);
    const depsDir = first.dir!;
    expect(fs.readFileSync(path.join(depsDir, ".factory-lock-hash"), "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);

    // a leftover file in node_modules must be gone after a reinstall caused by a changed lockfile
    fs.writeFileSync(path.join(depsDir, "node_modules", "stale.txt"), "x");
    fs.writeFileSync(path.join(dir, "package-lock.json"), '{"v":2}');
    await nodeEnvProvider.prepare(a);
    expect(calls).toHaveLength(2);
    expect(fs.existsSync(path.join(depsDir, "node_modules", "stale.txt"))).toBe(false);
    expect(fs.existsSync(path.join(depsDir, "node_modules", "left", "index.js"))).toBe(true);

    // an existing hash but a deleted node_modules also reinstalls
    fs.rmSync(path.join(depsDir, "node_modules"), { recursive: true });
    await nodeEnvProvider.prepare(a);
    expect(calls).toHaveLength(3);
  });

  it("an install failure returns notes with the output tail and no links (never throws)", async () => {
    const dataDir = fresh("data");
    const dir = source({ "package.json": pkg(DEPS), "package-lock.json": "{}" });
    const bad = scripted({ fail: /npm/, failTail: `${"noise\n".repeat(500)}npm error code ETARGET\nnpm error notarget No matching version found for left@9` });
    const env = await nodeEnvProvider.prepare(args({ dir, dataDir, run: bad.run, packageManager: "npm" }));
    expect(env.links).toEqual([]);
    expect(env.vars).toEqual({});
    const notes = env.notes.join("\n");
    expect(notes).toMatch(/install failed/);
    expect(notes).toContain("ETARGET");
    expect(notes.length).toBeLessThan(2500);
    expect(bad.calls.length).toBe(2); // the plain install, then the --ignore-scripts retry
    expect(bad.calls[1]!.cmd).toContain("--ignore-scripts");

    const thrown = await nodeEnvProvider.prepare(args({ dir, dataDir: fresh("data"), run: scripted({ throws: true }).run, packageManager: "npm" }));
    expect(thrown.links).toEqual([]);
    expect(thrown.notes.join("\n")).toMatch(/spawn exploded/);

    const timeout = await nodeEnvProvider.prepare(args({ dir, dataDir: fresh("data"), run: () => ({ code: null, timedOut: true, tail: "slow", ms: 9 }), packageManager: "npm" }));
    expect(timeout.links).toEqual([]);
    expect(timeout.notes.join("\n")).toMatch(/timed out/);
  });

  it("retries without lifecycle scripts when a prepare/postinstall script is what failed, and says so", async () => {
    const dataDir = fresh("data");
    const dir = source({ "package.json": pkg({ ...DEPS, scripts: { prepare: "npm run build" } }), "package-lock.json": "{}" });
    const { run, calls } = scripted({ fail: /^(?!.*--ignore-scripts)/, failTail: "sh: build: not found" });
    const env = await nodeEnvProvider.prepare(args({ dir, dataDir, run, packageManager: "npm" }));
    expect(calls.map((c) => c.cmd.includes("--ignore-scripts"))).toEqual([false, true]);
    expect(env.links).toHaveLength(1);
    expect(env.notes.join("\n")).toMatch(/without lifecycle scripts/);
  });

  it("copies patches and workspace manifests, but not source files", async () => {
    const dataDir = fresh("data");
    const dir = source({
      "package.json": pkg({ workspaces: ["packages/*"] }),
      "package-lock.json": "{}",
      "patches/left+1.0.0.patch": "diff",
      "packages/a/package.json": pkg({ name: "a", dependencies: { left: "1" } }),
      "packages/a/src/index.js": "SOURCE",
      "packages/a/node_modules/junk/x.js": "JUNK",
    });
    const { run } = scripted();
    const env = await nodeEnvProvider.prepare(args({ dir, dataDir, run, packageManager: "npm" }));
    const depsDir = env.dir!;
    expect(fs.existsSync(path.join(depsDir, "patches", "left+1.0.0.patch"))).toBe(true);
    expect(fs.existsSync(path.join(depsDir, "packages", "a", "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(depsDir, "packages", "a", "src"))).toBe(false);
    expect(fs.existsSync(path.join(depsDir, "packages", "a", "node_modules"))).toBe(false);
    expect(env.links).toHaveLength(1);
  });

  it("writes nothing outside <dataDir> and never touches the source dir (before/after listings)", async () => {
    const sandbox = fresh("sandbox");
    const dataDir = path.join(sandbox, "data");
    const home = path.join(sandbox, "home");
    fs.mkdirSync(dataDir);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, ".npmrc"), "x=1\n");
    const dir = path.join(sandbox, "client");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), pkg(DEPS));
    fs.writeFileSync(path.join(dir, "package-lock.json"), "{}");
    fs.writeFileSync(path.join(dir, "src", "a.js"), "a");

    const listing = (root: string): string[] => {
      const out: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          out.push(`${path.relative(root, p)}|${e.isFile() ? fs.statSync(p).size : "d"}|${e.isFile() ? fs.readFileSync(p, "utf8").length : ""}`);
          if (e.isDirectory()) walk(p);
        }
      };
      walk(root);
      return out.sort();
    };
    const outsideData = () => listing(sandbox).filter((l) => !l.startsWith("data"));
    const before = outsideData();
    const { run } = scripted();
    const env = await nodeEnvProvider.prepare(args({ dir, dataDir, run, packageManager: "npm" }));
    expect(env.links).toHaveLength(1);
    expect(outsideData()).toEqual(before); // source dir + "home" + everything else untouched
    expect(listing(dataDir).length).toBeGreaterThan(0);
    // every path the provider reports lives under dataDir
    expect(inside(env.dir!, dataDir)).toBe(true);
    for (const l of env.links) expect(inside(l.target, dataDir)).toBe(true);
  });
});

/* ------------------------------------------------------------------ link / unlink helpers */

describe("linkNodeModules / unlinkNodeModules", () => {
  function target(): string {
    const t = path.join(fresh("deps"), "node_modules");
    fs.mkdirSync(path.join(t, "left"), { recursive: true });
    fs.writeFileSync(path.join(t, "left", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(t, "keep.txt"), "must survive");
    return t;
  }
  const mkEnv = (links: { name: string; target: string }[]) => ({ kind: "node", vars: {}, links, preparedAt: "now", notes: [] });

  it("links a junction/symlink that resolves to the target, creating parent dirs", () => {
    const t = target();
    const wt = fresh("wt");
    const env = mkEnv([
      { name: "node_modules", target: t },
      { name: "packages/web/node_modules", target: t },
    ]);
    const r = linkNodeModules(wt, env);
    expect(r).toEqual({ linked: ["node_modules", "packages/web/node_modules"], skipped: [] });
    expect(fs.lstatSync(path.join(wt, "node_modules")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(wt, "node_modules", "left", "index.js"), "utf8")).toContain("module.exports");
    expect(fs.readFileSync(path.join(wt, "packages", "web", "node_modules", "keep.txt"), "utf8")).toBe("must survive");
  });

  it("skips when the link path already exists (a client node_modules is never replaced) or the target is missing or the name escapes the worktree", () => {
    const t = target();
    const wt = fresh("wt");
    fs.mkdirSync(path.join(wt, "node_modules"));
    fs.writeFileSync(path.join(wt, "node_modules", "client.txt"), "client's own");
    const r = linkNodeModules(wt, mkEnv([{ name: "node_modules", target: t }, { name: "other/node_modules", target: path.join(t, "nope") }, { name: "../escape", target: t }]));
    expect(r.linked).toEqual([]);
    expect(r.skipped).toEqual(["node_modules", "other/node_modules", "../escape"]);
    expect(fs.readFileSync(path.join(wt, "node_modules", "client.txt"), "utf8")).toBe("client's own");
    expect(fs.existsSync(path.join(wt, "..", "escape"))).toBe(false);
    // calling again after a successful link skips too (idempotent)
    const wt2 = fresh("wt");
    expect(linkNodeModules(wt2, mkEnv([{ name: "node_modules", target: t }])).linked).toEqual(["node_modules"]);
    expect(linkNodeModules(wt2, mkEnv([{ name: "node_modules", target: t }]))).toEqual({ linked: [], skipped: ["node_modules"] });
  });

  it("unlink removes only the link: the target's contents survive, and real directories are left alone", () => {
    const t = target();
    const wt = fresh("wt");
    const env = mkEnv([
      { name: "node_modules", target: t },
      { name: "packages/web/node_modules", target: t },
    ]);
    linkNodeModules(wt, env);
    expect(unlinkNodeModules(wt, env).sort()).toEqual(["node_modules", "packages/web/node_modules"]);
    expect(fs.existsSync(path.join(wt, "node_modules"))).toBe(false);
    expect(fs.readFileSync(path.join(t, "keep.txt"), "utf8")).toBe("must survive");
    expect(fs.readFileSync(path.join(t, "left", "index.js"), "utf8")).toContain("module.exports");

    // unlinking again, or a worktree where the link was never created, is a no-op
    expect(unlinkNodeModules(wt, env)).toEqual([]);

    // a REAL node_modules directory in the worktree (e.g. the client's) is never removed
    const wt2 = fresh("wt");
    fs.mkdirSync(path.join(wt2, "node_modules"));
    fs.writeFileSync(path.join(wt2, "node_modules", "client.txt"), "client's own");
    expect(unlinkNodeModules(wt2, env)).toEqual([]);
    expect(fs.readFileSync(path.join(wt2, "node_modules", "client.txt"), "utf8")).toBe("client's own");
  });

  it("removing the whole worktree after unlink leaves the target intact", () => {
    const t = target();
    const wt = fresh("wt");
    const env = mkEnv([{ name: "node_modules", target: t }]);
    linkNodeModules(wt, env);
    unlinkNodeModules(wt, env);
    fs.rmSync(wt, { recursive: true, force: true });
    expect(fs.readFileSync(path.join(t, "keep.txt"), "utf8")).toBe("must survive");
  });
});

