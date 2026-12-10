import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { onboardRepo } from "../src/onboard/index.ts";
import { ensureIntegration, linkSpecFor } from "../src/pipeline/common.ts";
import { cleanupWorkOrder, createWorktree, detachLinks, ensureRepoCache, leftovers, linkPaths, linkProblem, normalizeLinkPath, removeWorktree } from "../src/vcs/index.ts";
import { checkBash } from "../src/worker/guard.ts";
import { makeClientRepo, makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";
import { git as runGit } from "../src/eval/gitutil.ts";

const tmp: string[] = [];
const mk = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  tmp.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
});

/** A client repo whose checkout owns node_modules + a generated dir (both untracked), as a real project would. */
function clientWithDeps() {
  const root = mk("links-");
  const client = makeClientRepo(root, "client");
  fs.writeFileSync(path.join(client, ".gitignore"), "node_modules/\nsrc/gen/\n");
  runGit(client, ["add", ".gitignore"]);
  runGit(client, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore"]);
  fs.mkdirSync(path.join(client, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(client, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  fs.mkdirSync(path.join(client, "src", "gen"), { recursive: true });
  fs.writeFileSync(path.join(client, "src", "gen", "client.js"), "export const generated = true;\n");
  return { root, client };
}

describe("normalizeLinkPath / linkProblem", () => {
  it("accepts plain relative dirs and rejects anything that could escape or glob", () => {
    expect(normalizeLinkPath("node_modules")).toBe("node_modules");
    expect(normalizeLinkPath(".\\src\\gen\\")).toBe("src/gen");
    for (const bad of ["", "/abs", "C:/abs", "..", "a/../b", ".git", "a/.git/x", "src/*", "a\0b", "a//b"]) expect(normalizeLinkPath(bad), bad).toBeUndefined();
  });

  it("refuses missing paths, files and directories that hold tracked files", () => {
    const { client } = clientWithDeps();
    expect(linkProblem(client, "node_modules")).toBeNull();
    expect(linkProblem(client, "src/gen")).toBeNull();
    expect(linkProblem(client, "nope")).toMatch(/does not exist/);
    expect(linkProblem(client, "package.json")).toMatch(/not a directory/);
    expect(linkProblem(client, "src")).toMatch(/tracked files/);
    expect(linkProblem(client, "../x")).toMatch(/not a valid/);
  });
});

describe("dependency links in worktrees", () => {
  it("links node_modules + a generated dir, hides them from git, and every removal leaves the client's files alone", () => {
    const { root, client } = clientWithDeps();
    const cache = ensureRepoCache(client, path.join(root, "cache"), "client").path;
    const workRoot = path.join(root, "work");
    const wt = createWorktree({ cache, workRoot, woId: "wo_a", taskId: "t1", candId: "c1", baseRef: "HEAD", links: { sourceRoot: client, paths: ["node_modules", "src/gen", "src/gen", "missing"] } });
    expect(wt.linked).toEqual(["node_modules", "src/gen"]);
    expect(wt.linkSkipped?.map((s) => s.path)).toEqual(["missing"]);
    expect(fs.readFileSync(path.join(wt.path, "node_modules", "pkg", "index.js"), "utf8")).toContain("module.exports");
    expect(fs.readFileSync(path.join(wt.path, "src", "gen", "client.js"), "utf8")).toContain("generated");

    // git never sees the links: no status noise, `git clean -fd` does not touch them, snapshots/diffs ignore them
    expect(leftovers(wt.path)).toEqual([]);
    runGit(wt.path, ["clean", "-fdq"]);
    expect(fs.existsSync(path.join(wt.path, "node_modules", "pkg", "index.js"))).toBe(true);

    removeWorktree(cache, { path: wt.path, branch: wt.branch });
    expect(fs.existsSync(wt.path)).toBe(false);
    expect(fs.readFileSync(path.join(client, "node_modules", "pkg", "index.js"), "utf8")).toContain("module.exports");
    expect(fs.readFileSync(path.join(client, "src", "gen", "client.js"), "utf8")).toContain("generated");
  });

  it("cleanupWorkOrder and a plain directory delete are also safe", () => {
    const { root, client } = clientWithDeps();
    const cache = ensureRepoCache(client, path.join(root, "cache"), "client").path;
    const workRoot = path.join(root, "work");
    const links = { sourceRoot: client, paths: ["node_modules"] };
    createWorktree({ cache, workRoot, woId: "wo_b", taskId: "integration", candId: "main", baseRef: "HEAD", links });
    createWorktree({ cache, workRoot, woId: "wo_b", taskId: "t1", candId: "c1", baseRef: "HEAD", links });
    const r = cleanupWorkOrder(cache, workRoot, "wo_b");
    expect(r.removedWorktrees).toHaveLength(2);
    expect(fs.existsSync(path.join(workRoot, "wo_b"))).toBe(false);
    expect(fs.existsSync(path.join(client, "node_modules", "pkg", "index.js"))).toBe(true);

    // a worktree directory that git no longer knows: detachLinks unlinks without following
    const loose = mk("loose-");
    const wt = path.join(loose, "wt");
    fs.mkdirSync(wt);
    expect(linkPaths(wt, links).linked).toEqual(["node_modules"]); // not a git worktree: links fine, excludes best-effort
    expect(detachLinks(wt)).toBe(1);
    expect(fs.existsSync(path.join(wt, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(client, "node_modules", "pkg", "index.js"))).toBe(true);
  });

  it("does not link over a path that already exists in the worktree", () => {
    const { root, client } = clientWithDeps();
    const cache = ensureRepoCache(client, path.join(root, "cache"), "client").path;
    const wt = createWorktree({ cache, workRoot: path.join(root, "work"), woId: "wo_c", taskId: "t1", candId: "c1", baseRef: "HEAD" });
    const r = linkPaths(wt.path, { sourceRoot: client, paths: ["src"] }); // tracked: src exists in the checkout
    expect(r.linked).toEqual([]);
    expect(r.skipped[0]?.reason).toMatch(/tracked files|already exists/);
  });
});

describe("pipeline wiring", () => {
  let fx: Fixture;
  beforeAll(async () => {
    fx = await makeFixture();
  });
  afterAll(() => fx.cleanup());

  it("linkSpecFor follows the repo config", () => {
    expect(linkSpecFor(fx.repo)).toBeUndefined();
    expect(linkSpecFor({ ...fx.repo, linkDeps: true })?.paths).toEqual(["node_modules"]);
    expect(linkSpecFor({ ...fx.repo, linkDeps: true, linkPaths: ["src/gen"] })?.paths).toEqual(["node_modules", "src/gen"]);
    expect(linkSpecFor({ ...fx.repo, linkPaths: ["src/gen"] })?.sourceRoot).toBe(fx.repo.sourcePath);
  });

  it("the integration worktree gets the dependency links", () => {
    fs.mkdirSync(path.join(fx.clientPath, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(fx.clientPath, "node_modules", "dep", "x.js"), "1");
    const wo = fx.newWorkOrder({ title: "links" });
    const integ = ensureIntegration(fx.deps, wo, { ...fx.repo, linkDeps: true });
    expect(fs.readFileSync(path.join(integ.path, "node_modules", "dep", "x.js"), "utf8")).toBe("1");
    expect(leftovers(integ.path)).toEqual([]);
    expect(ensureIntegration(fx.deps, wo, { ...fx.repo, linkDeps: true }).path).toBe(integ.path); // idempotent
    cleanupWorkOrder(integ.cache, fx.paths.workRoot, wo.id);
    expect(fs.existsSync(path.join(fx.clientPath, "node_modules", "dep", "x.js"))).toBe(true);
  });
});

describe("onboarding with links and command overrides", () => {
  it("linkDeps works without a baseline when node_modules exists, and says so when it does not", async () => {
    const { client } = clientWithDeps();
    const data = mk("data-");
    const c = await onboardRepo({ sourcePath: client, dataDir: data, linkDeps: true, linkPaths: ["src/gen", "node_modules"] });
    expect(c.linkDeps).toBe(true);
    expect(c.linkPaths).toEqual(["src/gen"]);
    expect(c.warnings.some((w) => /node_modules is linked/.test(w))).toBe(true);

    fs.rmSync(path.join(client, "node_modules"), { recursive: true, force: true });
    const d = await onboardRepo({ sourcePath: client, dataDir: data, repoId: "again", linkDeps: true });
    expect(d.linkDeps).toBe(false);
    expect(d.warnings.some((w) => /no node_modules/.test(w))).toBe(true);
  });

  it("rejects an unusable link path", async () => {
    const { client } = clientWithDeps();
    const data = mk("data-");
    await expect(onboardRepo({ sourcePath: client, dataDir: data, linkPaths: ["../outside"] })).rejects.toThrow(/not a valid/);
    await expect(onboardRepo({ sourcePath: client, dataDir: data, linkPaths: ["nope"] })).rejects.toThrow(/does not exist/);
    await expect(onboardRepo({ sourcePath: client, dataDir: data, linkPaths: ["src"] })).rejects.toThrow(/tracked files/);
  });

  it("overrides, disables and adds gate commands", async () => {
    const { client } = clientWithDeps();
    const c = await onboardRepo({ sourcePath: client, dataDir: mk("data-"), commands: { test: "npm run test:unit", lint: "npm run lint", typecheck: null } });
    expect(c.commands.test?.cmd).toBe("npm run test:unit");
    expect(c.commands.test?.baseline).toBe("not_run");
    expect(c.commands.lint?.cmd).toBe("npm run lint");
    expect(c.commands.typecheck).toBeUndefined();
    expect(c.warnings.some((w) => /test command overridden/.test(w))).toBe(true);
    await expect(onboardRepo({ sourcePath: client, dataDir: mk("data-"), repoId: "bad", commands: { test: "a\nb" } })).rejects.toThrow(/invalid test command/);
  });
});

describe("worker guard", () => {
  it("denies package installs (links share the client's node_modules) but not running tests", () => {
    for (const c of ["npm install left-pad", "npm i", "npm ci", "pnpm add x", "yarn add x", "npm uninstall x", "bun install"]) expect(checkBash(c), c).not.toBeNull();
    for (const c of ["npm test", "npx vitest run tests/a.test.ts", "npm run typecheck", "node --test", "ls node_modules"]) expect(checkBash(c), c).toBeNull();
  });
});
