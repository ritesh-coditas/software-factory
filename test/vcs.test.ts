import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { git, resolveSha } from "../src/eval/gitutil.ts";
import {
  branchName,
  deliveryBranchName,
  changedEntries,
  changedFiles,
  cleanupWorkOrder,
  commitAll,
  createWorktree,
  diffStat,
  ensureRepoCache,
  headSha,
  isClean,
  leftovers,
  listWorktrees,
  mergeBaseIsUpToDate,
  parseBranchName,
  rebaseOnto,
  refreshRepoCache,
  removeWorktree,
  sanitizeSegment,
  VcsError,
  worktreePath,
  type RepoCache,
} from "../src/vcs/index.ts";
import { buildRepo } from "./eval-fixture.ts";

// Every path below contains spaces on purpose (the real repo path does too).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory vcs test "));
let counter = 0;
const fresh = (label: string) => path.join(tmp, `${label} ${++counter}`);

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const BASE_FILES = {
  "a.txt": "1\n2\n3\n",
  "b.txt": "bye\n",
  "c.txt": "rename me\nline two\nline three\n",
  "src/app.js": "export const x = 1;\n",
};

interface Env {
  client: string;
  cacheRoot: string;
  workRoot: string;
  cache: RepoCache;
  baseSha: string;
}

/** Client repo with one commit + a factory cache of it. */
function setup(files: Record<string, string | null> = BASE_FILES): Env {
  const client = fresh("client repo");
  const [baseSha] = buildRepo(client, [{ msg: "init", files }]);
  const cacheRoot = fresh("cache root");
  const workRoot = fresh("work root");
  const cache = ensureRepoCache(client, cacheRoot, "my-repo");
  return { client, cacheRoot, workRoot, cache, baseSha: baseSha! };
}

const wtOpts = (e: Env, over: Partial<{ woId: string; taskId: string; candId: string; baseRef: string }> = {}) => ({
  cache: e.cache.path,
  workRoot: e.workRoot,
  woId: "wo-1",
  taskId: "t1",
  candId: "c1",
  baseRef: e.baseSha,
  ...over,
});

const write = (dir: string, rel: string, content: string) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
};

function dirSnapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        const rel = path.relative(dir, p);
        // the index is rewritten by plain `git status` (racy-git refresh) even in the client itself: compare content only
        const mtime = rel === path.join(".git", "index") ? 0 : st.mtimeMs;
        out[rel] = `${st.size}:${mtime}:${createHash("sha1").update(fs.readFileSync(p)).digest("hex")}`;
      }
    }
  };
  walk(dir);
  return out;
}

describe("naming", () => {
  it("builds factory/<wo>/<task>/<cand> and parses it back", () => {
    expect(branchName("wo-1", "t2", "c3")).toBe("factory/wo-1/t2/c3");
    // delivery branch must not collide (git ref dir/file conflict) with candidate branches of the same work order
    expect(deliveryBranchName("wo-1")).toBe("factory-delivery/wo-1");
    expect(() => deliveryBranchName("../x")).toThrow(VcsError);
    expect(parseBranchName("factory/wo-1/t2/c3")).toEqual({ woId: "wo-1", taskId: "t2", candId: "c3" });
    expect(parseBranchName("main")).toBeNull();
    expect(parseBranchName("factory/wo-1")).toBeNull();
  });

  it("rejects path traversal and odd characters", () => {
    for (const bad of ["", "..", "../x", "a/b", "a\\b", "a b", "-x", ".hidden", "x.lock", "x.", "a..b", "a:b", "a~b", "a^b", "a*b", "a@{b", "CON", "nul.txt", "x".repeat(65), "é"]) {
      expect(() => branchName(bad, "t", "c"), `woId ${JSON.stringify(bad)}`).toThrow(VcsError);
      expect(() => branchName("wo", bad, "c")).toThrow(VcsError);
      expect(() => branchName("wo", "t", bad)).toThrow(VcsError);
    }
    expect(() => branchName("../etc", "t", "c")).toThrowError(/unsafe woId/);
  });

  it("sanitizeSegment makes free text safe but still refuses traversal", () => {
    expect(sanitizeSegment("Fix login bug!")).toBe("Fix-login-bug");
    expect(sanitizeSegment("  PROJ-123: crash on  save ")).toBe("PROJ-123-crash-on-save");
    expect(() => sanitizeSegment("../etc/passwd")).toThrow(VcsError);
    expect(() => sanitizeSegment("a\\b")).toThrow(VcsError);
    expect(() => sanitizeSegment("!!!")).toThrow(VcsError);
  });

  it("worktreePath stays inside the work root", () => {
    const root = fresh("root");
    const p = worktreePath(root, "wo-1", "t1", "c1");
    expect(p.startsWith(path.resolve(root) + path.sep)).toBe(true);
    expect(p.endsWith(path.join("wo-1", "t1", "c1"))).toBe(true);
    expect(() => worktreePath(root, "..", "t1", "c1")).toThrow(VcsError);
  });
});

describe("repo cache", () => {
  let e: Env;
  beforeAll(() => {
    e = setup();
  });

  it("clones into <cacheRoot>/<repoId> with factory config", () => {
    expect(e.cache.path).toBe(path.resolve(e.cacheRoot, "my-repo"));
    expect(e.cache.headSha).toBe(e.baseSha);
    expect(e.cache.defaultBranch).toBe(git(e.client, ["symbolic-ref", "--short", "HEAD"]).trim());
    const cfg = (k: string) => git(e.cache.path, ["config", "--get", k]).trim();
    expect(cfg("core.autocrlf")).toBe("false");
    expect(cfg("commit.gpgsign")).toBe("false");
    expect(cfg("user.name")).toBe("factory");
    expect(cfg("user.email")).toBe("factory@factory.local");
    expect(path.resolve(cfg("remote.origin.url"))).toBe(path.resolve(e.client));
    expect(fs.existsSync(path.join(e.cache.path, "src", "app.js"))).toBe(true);
    // independent object store: the cache does not borrow from the client via alternates
    expect(fs.existsSync(path.join(e.cache.path, ".git", "objects", "info", "alternates"))).toBe(false);
  });

  it("is idempotent and refuses a cache that belongs to another repo or a non-repo source", () => {
    const again = ensureRepoCache(e.client, e.cacheRoot, "my-repo");
    expect(again).toEqual(e.cache);
    const other = fresh("other client");
    buildRepo(other, [{ msg: "init", files: { "z.txt": "z\n" } }]);
    expect(() => ensureRepoCache(other, e.cacheRoot, "my-repo")).toThrowError(/origin/);
    const notRepo = fresh("not a repo");
    fs.mkdirSync(notRepo, { recursive: true });
    expect(() => ensureRepoCache(notRepo, e.cacheRoot, "x1")).toThrow(VcsError);
    expect(() => ensureRepoCache(e.client, e.cacheRoot, "../escape")).toThrow(VcsError);
  });

  it("NEVER touches the client checkout (HEAD, index, status, worktree list, .git contents)", () => {
    const client = fresh("busy client");
    buildRepo(client, [{ msg: "init", files: BASE_FILES }]);
    // a dirty client: modified tracked file, staged file, untracked file
    write(client, "a.txt", "1\n2\n3\nlocal edit\n");
    write(client, "staged.txt", "staged\n");
    git(client, ["add", "staged.txt"]);
    write(client, "untracked file.txt", "u\n");
    git(client, ["status", "--porcelain"]); // let git settle any index refresh before the baseline
    const snap = () => ({
      head: git(client, ["rev-parse", "HEAD"]),
      branch: git(client, ["symbolic-ref", "HEAD"]),
      index: createHash("sha1").update(fs.readFileSync(path.join(client, ".git", "index"))).digest("hex"),
      status: git(client, ["status", "--porcelain=v1", "--untracked-files=all"]),
      worktrees: git(client, ["worktree", "list", "--porcelain"]),
      branches: git(client, ["branch", "-a", "--format=%(refname)"]),
      files: dirSnapshot(client),
    });
    const before = snap();

    const cacheRoot = fresh("cache root");
    const workRoot = fresh("work root");
    const cache = ensureRepoCache(client, cacheRoot, "busy");
    refreshRepoCache(cache.path);
    const wt = createWorktree({ cache: cache.path, workRoot, woId: "wo-1", taskId: "t1", candId: "c1", baseRef: cache.headSha });
    write(wt.path, "new.txt", "n\n");
    commitAll(wt.path, "candidate work");
    rebaseOnto(wt.path, cache.defaultBranch);
    refreshRepoCache(cache.path);
    cleanupWorkOrder(cache.path, workRoot, "wo-1");

    const after = snap();
    expect(after).toEqual(before);
    expect(after.worktrees.match(/^worktree /gm)).toHaveLength(1);
    // the factory's local edit is not in the cache (only committed state is mirrored)
    expect(fs.readFileSync(path.join(cache.path, "a.txt"), "utf8")).toBe("1\n2\n3\n");
  });

  it("refresh picks up new client commits and fast-forwards the default branch", () => {
    const e2 = setup();
    expect(refreshRepoCache(e2.cache.path)).toMatchObject({ updated: false, headSha: e2.baseSha });
    const [newSha] = buildRepo(e2.client, [{ msg: "client moves on", files: { "a.txt": "1\n2\n3\n4\n", "added later.txt": "hi\n" } }]);
    const r = refreshRepoCache(e2.cache.path);
    expect(r.updated).toBe(true);
    expect(r.previousSha).toBe(e2.baseSha);
    expect(r.headSha).toBe(newSha);
    expect(r.defaultBranch).toBe(e2.cache.defaultBranch);
    expect(resolveSha(e2.cache.path, e2.cache.defaultBranch)).toBe(newSha);
    expect(fs.readFileSync(path.join(e2.cache.path, "added later.txt"), "utf8")).toBe("hi\n");
    expect(isClean(e2.cache.path)).toBe(true);
  });

  it("refresh follows a client history rewrite (cache is a disposable mirror)", () => {
    const e2 = setup();
    buildRepo(e2.client, [{ msg: "second", files: { "a.txt": "changed\n" } }]);
    refreshRepoCache(e2.cache.path);
    git(e2.client, ["reset", "-q", "--hard", e2.baseSha]);
    write(e2.client, "other.txt", "o\n");
    git(e2.client, ["add", "-A"]);
    git(e2.client, ["-c", "user.name=d", "-c", "user.email=d@x", "commit", "-q", "-m", "rewritten"]);
    const r = refreshRepoCache(e2.cache.path);
    expect(r.headSha).toBe(headSha(e2.client));
  });

  it("copes with a client checked out on a detached HEAD", () => {
    const client = fresh("detached client");
    const [sha] = buildRepo(client, [{ msg: "init", files: BASE_FILES }]);
    git(client, ["checkout", "-q", "--detach"]);
    const [onDetached] = buildRepo(client, [{ msg: "commit on detached head", files: { "d.txt": "d\n" } }]);
    const cache = ensureRepoCache(client, fresh("cache root"), "det");
    expect(cache.defaultBranch).toBe("factory-base");
    expect(cache.headSha).toBe(onDetached);
    expect(onDetached).not.toBe(sha);
    const [next] = buildRepo(client, [{ msg: "more", files: { "e.txt": "e\n" } }]);
    expect(refreshRepoCache(cache.path)).toMatchObject({ updated: true, headSha: next });

    // opt-in hardlinked clone works too
    const hl = ensureRepoCache(client, fresh("cache root"), "hl", { hardlinks: true });
    expect(hl.headSha).toBe(next);
  });
});

describe("worktrees", () => {
  it("creates a worktree on factory/<wo>/<task>/<cand> at the base ref", () => {
    const e = setup();
    const wt = createWorktree(wtOpts(e, { baseRef: e.cache.defaultBranch }));
    expect(wt.branch).toBe("factory/wo-1/t1/c1");
    expect(wt.path).toBe(path.resolve(e.workRoot, "wo-1", "t1", "c1"));
    expect(wt.baseSha).toBe(e.baseSha);
    expect(fs.readFileSync(path.join(wt.path, "a.txt"), "utf8")).toBe("1\n2\n3\n");
    expect(git(wt.path, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe(wt.branch);
    expect(headSha(wt.path)).toBe(e.baseSha);
    const listed = listWorktrees(e.cache.path);
    expect(listed).toHaveLength(2);
    expect(listed[0]!.isMain).toBe(true);
    expect(listed[1]).toMatchObject({ branch: wt.branch, isMain: false, detached: false, head: e.baseSha });
    expect(isClean(wt.path)).toBe(true);
  });

  it("refuses a duplicate branch or an existing path with a clear error, and bad names/refs", () => {
    const e = setup();
    createWorktree(wtOpts(e));
    expect(() => createWorktree(wtOpts(e))).toThrowError(/already exists/);
    try {
      createWorktree(wtOpts(e));
    } catch (err) {
      expect((err as VcsError).code).toBe("BRANCH_EXISTS");
    }
    const occupied = path.join(e.workRoot, "wo-1", "t1", "c2");
    fs.mkdirSync(occupied, { recursive: true });
    expect(() => createWorktree(wtOpts(e, { candId: "c2" }))).toThrowError(/path already exists/);
    expect(() => createWorktree(wtOpts(e, { candId: "c9", baseRef: "no-such-ref" }))).toThrowError(/cannot resolve ref/);
    expect(() => createWorktree(wtOpts(e, { candId: "c9", baseRef: "--evil" }))).toThrow(VcsError);
    expect(() => createWorktree(wtOpts(e, { woId: "../../escape" }))).toThrowError(/unsafe woId/);
    expect(() => createWorktree(wtOpts(e, { taskId: "a/b" }))).toThrowError(/unsafe taskId/);
    expect(fs.existsSync(path.join(e.workRoot, "escape"))).toBe(false);
    expect(listWorktrees(e.cache.path)).toHaveLength(2); // main + c1 only
  });

  it("two worktrees from the same base are independent", () => {
    const e = setup();
    const w1 = createWorktree(wtOpts(e, { candId: "c1" }));
    const w2 = createWorktree(wtOpts(e, { candId: "c2" }));
    write(w1.path, "a.txt", "edited in one\n");
    write(w1.path, "only-in-one.txt", "x\n");
    expect(fs.readFileSync(path.join(w2.path, "a.txt"), "utf8")).toBe("1\n2\n3\n");
    expect(fs.existsSync(path.join(w2.path, "only-in-one.txt"))).toBe(false);
    expect(isClean(w2.path)).toBe(true);
    const sha1 = commitAll(w1.path, "candidate one")!;
    expect(headSha(w2.path)).toBe(e.baseSha);
    expect(resolveSha(w2.path, "HEAD")).not.toBe(sha1);
    expect(git(e.cache.path, ["rev-parse", w1.branch]).trim()).toBe(sha1);
    expect(git(e.cache.path, ["rev-parse", w2.branch]).trim()).toBe(e.baseSha);
  });

  it("removeWorktree force-removes a dirty worktree; branch kept or deleted on request", () => {
    const e = setup();
    const w1 = createWorktree(wtOpts(e, { candId: "c1" }));
    const w2 = createWorktree(wtOpts(e, { candId: "c2" }));
    write(w1.path, "dirty.txt", "d\n");
    removeWorktree(e.cache.path, w1);
    expect(fs.existsSync(w1.path)).toBe(false);
    expect(git(e.cache.path, ["branch", "--list", w1.branch]).trim()).toBe("");
    removeWorktree(e.cache.path, w2, { deleteBranch: false });
    expect(fs.existsSync(w2.path)).toBe(false);
    expect(git(e.cache.path, ["branch", "--list", w2.branch]).trim()).not.toBe("");
    expect(listWorktrees(e.cache.path)).toHaveLength(1);
    removeWorktree(e.cache.path, w2); // already gone: idempotent, now drops the branch
    expect(git(e.cache.path, ["branch", "--list", w2.branch]).trim()).toBe("");
    // refuses to rm -rf a directory that is not a worktree of this cache
    const stray = fresh("stray dir");
    fs.mkdirSync(stray);
    expect(() => removeWorktree(e.cache.path, { path: stray })).toThrow(VcsError);
    expect(fs.existsSync(stray)).toBe(true);
  });

  it("cleanupWorkOrder removes all dirs and branches of that WO only", () => {
    const e = setup();
    const a = createWorktree(wtOpts(e, { woId: "wo-1", taskId: "t1", candId: "c1" }));
    const b = createWorktree(wtOpts(e, { woId: "wo-1", taskId: "t1", candId: "c2" }));
    const c = createWorktree(wtOpts(e, { woId: "wo-1", taskId: "t2", candId: "c1" }));
    const keep = createWorktree(wtOpts(e, { woId: "wo-2", taskId: "t1", candId: "c1" }));
    write(b.path, "dirty.txt", "d\n");
    commitAll(c.path, "nothing") ;
    write(c.path, "w.txt", "w\n");
    commitAll(c.path, "work");
    // an orphan branch of the WO whose worktree dir was already deleted by hand
    git(e.cache.path, ["branch", "factory/wo-1/t9/c1", e.baseSha]);

    const res = cleanupWorkOrder(e.cache.path, e.workRoot, "wo-1");
    expect(res.removedWorktrees).toHaveLength(3);
    expect(res.deletedBranches.sort()).toEqual([a.branch, b.branch, c.branch, "factory/wo-1/t9/c1"].sort());
    for (const w of [a, b, c]) expect(fs.existsSync(w.path)).toBe(false);
    expect(fs.existsSync(path.join(e.workRoot, "wo-1"))).toBe(false);
    expect(git(e.cache.path, ["branch", "--list", "factory/wo-1/*"]).trim()).toBe("");
    expect(fs.existsSync(keep.path)).toBe(true);
    expect(git(e.cache.path, ["branch", "--list", keep.branch]).trim()).not.toBe("");
    expect(listWorktrees(e.cache.path).map((w) => w.branch)).toEqual([e.cache.defaultBranch, keep.branch]);
    // idempotent
    expect(cleanupWorkOrder(e.cache.path, e.workRoot, "wo-1")).toEqual({ removedWorktrees: [], deletedBranches: [] });
  });
});

describe("hygiene: status, commitAll, changedFiles, diffStat", () => {
  it("leftovers lists porcelain entries incl. rename-aware, untracked per file, ignored on request", () => {
    const e = setup();
    const w = createWorktree(wtOpts(e));
    expect(leftovers(w.path)).toEqual([]);
    write(w.path, "a.txt", "1\n2\n3\nmore\n"); // modified
    fs.rmSync(path.join(w.path, "b.txt")); // deleted
    git(w.path, ["mv", "c.txt", "moved name.txt"]); // renamed (staged)
    write(w.path, "new dir/new file.txt", "n\n"); // untracked, spaces
    write(w.path, "node_modules/pkg/index.js", "junk\n"); // ignored via info/exclude

    const byPath = Object.fromEntries(leftovers(w.path).map((x) => [x.path, x]));
    expect(byPath["a.txt"]!.kind).toBe("modified");
    expect(byPath["b.txt"]!.kind).toBe("deleted");
    expect(byPath["moved name.txt"]).toMatchObject({ kind: "renamed", origPath: "c.txt" });
    expect(byPath["new dir/new file.txt"]!.kind).toBe("untracked");
    expect(Object.keys(byPath).some((p) => p.includes("node_modules"))).toBe(false);
    expect(isClean(w.path)).toBe(false);

    const withIgnored = leftovers(w.path, { includeIgnored: true });
    expect(withIgnored.some((x) => x.kind === "ignored" && x.path.startsWith("node_modules"))).toBe(true);
  });

  it("commitAll returns a sha, null when clean, uses the factory identity, skips junk, ignores failing hooks", () => {
    const e = setup();
    const w = createWorktree(wtOpts(e));
    expect(commitAll(w.path, "nothing to do")).toBeNull();

    // a pre-commit hook that always fails must not block (--no-verify)
    const hooks = path.join(e.cache.path, ".git", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    write(w.path, "feature.txt", "feature\n");
    write(w.path, "node_modules/dep/index.js", "junk\n");
    write(w.path, "debug.log", "log\n");
    write(w.path, "pkg/__pycache__/x.pyc", "bin\n");
    git(w.path, ["add", "-f", "node_modules/dep/index.js"]); // worker force-staged junk by hand
    const sha = commitAll(w.path, "-weird message starting with dash\n\nbody line");
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(headSha(w.path)).toBe(sha);
    expect(git(w.path, ["log", "-1", "--format=%an <%ae> | %cn <%ce> | %s"]).trim()).toBe("factory <factory@factory.local> | factory <factory@factory.local> | -weird message starting with dash");
    expect(git(w.path, ["show", "--name-only", "--format=", "HEAD"]).trim()).toBe("feature.txt");
    expect(commitAll(w.path, "again")).toBeNull();
    expect(() => commitAll(w.path, "   ")).toThrowError(/empty/);
  });

  it("changedFiles/diffStat cover committed + uncommitted + rename + delete + untracked, without touching the index", () => {
    const e = setup();
    const w = createWorktree(wtOpts(e));
    write(w.path, "a.txt", "1\n2\n3\n4\n"); // +1
    expect(commitAll(w.path, "step 1")).not.toBeNull(); // committed part
    fs.rmSync(path.join(w.path, "b.txt")); // -1, uncommitted delete
    fs.renameSync(path.join(w.path, "c.txt"), path.join(w.path, "d e.txt")); // pure rename, unstaged on disk
    write(w.path, "new file.txt", "x\ny\n"); // +2, untracked
    write(w.path, "node_modules/x/y.js", "ignored\n");
    write(w.path, "build.log", "ignored\n");

    const statusBefore = git(w.path, ["status", "--porcelain=v1", "-z"]);
    expect(changedFiles(w.path, e.baseSha)).toEqual(["a.txt", "b.txt", "c.txt", "d e.txt", "new file.txt"]);
    const entries = changedEntries(w.path, e.baseSha);
    expect(entries).toContainEqual({ status: "M", path: "a.txt" });
    expect(entries).toContainEqual({ status: "D", path: "b.txt" });
    expect(entries).toContainEqual({ status: "A", path: "new file.txt" });
    expect(entries).toContainEqual({ status: "R", path: "d e.txt", oldPath: "c.txt" });
    expect(diffStat(w.path, e.baseSha)).toEqual({ files: 4, insertions: 3, deletions: 1, binary: 0 });
    // read-only: no staging side effects, no leftover temp index
    expect(git(w.path, ["status", "--porcelain=v1", "-z"])).toBe(statusBefore);
    expect(git(w.path, ["diff", "--cached", "--name-only"]).trim()).toBe("");

    // after committing everything the answer is unchanged (committed == uncommitted from the base's view)
    commitAll(w.path, "step 2");
    expect(isClean(w.path)).toBe(true);
    expect(changedFiles(w.path, e.baseSha)).toEqual(["a.txt", "b.txt", "c.txt", "d e.txt", "new file.txt"]);
    expect(diffStat(w.path, e.baseSha)).toEqual({ files: 4, insertions: 3, deletions: 1, binary: 0 });
    // relative to HEAD there is nothing left
    expect(changedFiles(w.path, "HEAD")).toEqual([]);
    expect(diffStat(w.path, "HEAD")).toEqual({ files: 0, insertions: 0, deletions: 0, binary: 0 });
  });

  it("counts binary files and handles unicode / space paths as POSIX", () => {
    const e = setup();
    const w = createWorktree(wtOpts(e));
    fs.mkdirSync(path.join(w.path, "dir with space"), { recursive: true });
    fs.writeFileSync(path.join(w.path, "dir with space", "café ☃.txt"), "hi\n");
    fs.writeFileSync(path.join(w.path, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    expect(changedFiles(w.path, e.baseSha)).toEqual(["blob.bin", "dir with space/café ☃.txt"]);
    expect(diffStat(w.path, e.baseSha)).toEqual({ files: 2, insertions: 1, deletions: 0, binary: 1 });
    expect(commitAll(w.path, "unicode")).not.toBeNull();
    expect(changedFiles(w.path, e.baseSha)).toContain("dir with space/café ☃.txt");
  });

  it("does not corrupt CRLF files even when the user's global autocrlf=true (cache pins autocrlf=false)", () => {
    const globalCfg = path.join(fresh("gitconfig dir") + ".cfg");
    fs.writeFileSync(globalCfg, "[core]\n\tautocrlf = true\n");
    const prev = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    try {
      const e = setup({ "win.txt": "a\r\nb\r\nc\r\n", "keep.txt": "k\n" });
      expect(git(e.cache.path, ["config", "--get", "core.autocrlf"]).trim()).toBe("false");
      const w = createWorktree(wtOpts(e));
      expect(fs.readFileSync(path.join(w.path, "win.txt"))).toEqual(Buffer.from("a\r\nb\r\nc\r\n"));
      expect(isClean(w.path)).toBe(true);
      fs.writeFileSync(path.join(w.path, "win.txt"), "a\r\nb\r\nc\r\nd\r\n");
      expect(diffStat(w.path, e.baseSha)).toEqual({ files: 1, insertions: 1, deletions: 0, binary: 0 });
      expect(commitAll(w.path, "crlf edit")).not.toBeNull();
      expect(git(w.path, ["show", "HEAD:win.txt"])).toBe("a\r\nb\r\nc\r\nd\r\n");
      expect(isClean(w.path)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prev;
    }
  });
});

describe("rebase / pre-verify", () => {
  it("rebaseOnto succeeds when the client moved on without conflict", () => {
    const e = setup();
    const w = createWorktree(wtOpts(e, { baseRef: e.cache.defaultBranch }));
    write(w.path, "feature.txt", "feature\n");
    const candSha = commitAll(w.path, "candidate")!;
    expect(mergeBaseIsUpToDate(w.path, e.cache.defaultBranch)).toBe(true);

    const [newSha] = buildRepo(e.client, [{ msg: "client moves on", files: { "other.txt": "other\n" } }]);
    refreshRepoCache(e.cache.path);
    expect(mergeBaseIsUpToDate(w.path, e.cache.defaultBranch)).toBe(false);

    const r = rebaseOnto(w.path, e.cache.defaultBranch);
    expect(r).toMatchObject({ ok: true, conflicts: [] });
    expect(r.head).not.toBe(candSha);
    expect(headSha(w.path)).toBe(r.head);
    expect(git(w.path, ["rev-parse", "HEAD~1"]).trim()).toBe(newSha);
    expect(fs.existsSync(path.join(w.path, "other.txt"))).toBe(true);
    expect(fs.existsSync(path.join(w.path, "feature.txt"))).toBe(true);
    expect(mergeBaseIsUpToDate(w.path, e.cache.defaultBranch)).toBe(true);
    expect(isClean(w.path)).toBe(true);
    expect(changedFiles(w.path, e.cache.defaultBranch)).toEqual(["feature.txt"]);
  });

  it("rebaseOnto aborts cleanly on conflict and leaves the worktree usable", () => {
    const e = setup();
    const w = createWorktree(wtOpts(e, { baseRef: e.cache.defaultBranch }));
    write(w.path, "a.txt", "1\nCANDIDATE\n3\n");
    write(w.path, "mine.txt", "mine\n");
    const candSha = commitAll(w.path, "candidate")!;

    buildRepo(e.client, [{ msg: "client edits same line", files: { "a.txt": "1\nCLIENT\n3\n" } }]);
    refreshRepoCache(e.cache.path);

    const r = rebaseOnto(w.path, e.cache.defaultBranch);
    expect(r.ok).toBe(false);
    expect(r.conflicts).toEqual(["a.txt"]);
    expect(r.head).toBe(candSha);
    // aborted: no rebase in progress, clean tree, still on the candidate branch with the original content
    expect(fs.existsSync(path.resolve(w.path, git(w.path, ["rev-parse", "--git-path", "rebase-merge"]).trim()))).toBe(false);
    expect(fs.existsSync(path.resolve(w.path, git(w.path, ["rev-parse", "--git-path", "rebase-apply"]).trim()))).toBe(false);
    expect(leftovers(w.path)).toEqual([]);
    expect(git(w.path, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe(w.branch);
    expect(headSha(w.path)).toBe(candSha);
    expect(fs.readFileSync(path.join(w.path, "a.txt"), "utf8")).toBe("1\nCANDIDATE\n3\n");
    // usable: further work can be committed
    write(w.path, "more.txt", "more\n");
    expect(commitAll(w.path, "after failed rebase")).not.toBeNull();
  });

  it("rebaseOnto refuses to run on a dirty worktree without changing anything", () => {
    const e = setup();
    const w = createWorktree(wtOpts(e));
    write(w.path, "dirty.txt", "d\n");
    const r = rebaseOnto(w.path, e.baseSha);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/uncommitted/);
    expect(fs.existsSync(path.join(w.path, "dirty.txt"))).toBe(true);
    expect(() => rebaseOnto(w.path, "no-such-ref")).toThrow(VcsError);
  });
});
