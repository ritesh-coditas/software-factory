import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGithubAdapter } from "../src/intake/github.ts";
import { adfToText, createJiraAdapter } from "../src/intake/jira.ts";
import { parseCommands } from "../src/intake/commands.ts";
import { INTAKE_ARTIFACT, syncIntake, type IntakeArtifact } from "../src/intake/sync.ts";
import { IntakeError, WORKPAD_MARKER, type ApprovalSignal, type IntakeAdapter, type IntakeItem } from "../src/intake/types.ts";
import { renderWorkpad } from "../src/intake/workpad.ts";
import type { EventRecord, WoState, WorkOrder } from "../src/schemas/index.ts";
import { makeFixture, type Fixture } from "./helpers/pipelineFixture.ts";

/* ------------------------------------------------------------------ */
/* Local fake servers (nothing here ever leaves 127.0.0.1)              */
/* ------------------------------------------------------------------ */

interface Logged {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}
interface FakeServer {
  url: string;
  log: Logged[];
  close: () => Promise<void>;
}

async function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any, log: Logged) => void): Promise<FakeServer> {
  const log: Logged[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const entry: Logged = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      log.push(entry);
      handler(req, res, entry.body, entry);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, log, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}

const GH_TOKEN = "ghp_SUPERSECRETTOKEN0123456789";

interface GhComment {
  id: number;
  body: string;
  user: { login: string; type: string };
  created_at: string;
}
interface GhFake extends FakeServer {
  issues: any[];
  comments: Map<number, GhComment[]>;
  issueLabels: Map<number, Set<string>>;
  mode: { rateLimit?: "403" | "429"; echoAuth?: boolean; infinite?: boolean };
  addComment: (n: number, login: string, body: string, type?: string) => number;
}

async function ghServer(): Promise<GhFake> {
  const issues: any[] = [];
  const comments = new Map<number, GhComment[]>();
  const issueLabels = new Map<number, Set<string>>();
  const mode: GhFake["mode"] = {};
  let nextId = 1000;
  const addComment: GhFake["addComment"] = (n, login, body, type = "User") => {
    const c: GhComment = { id: ++nextId, body, user: { login, type }, created_at: `2026-01-01T00:00:${String(nextId % 60).padStart(2, "0")}Z` };
    comments.set(n, [...(comments.get(n) ?? []), c]);
    return c.id;
  };
  const srv = await listen((req, res, body) => {
    const u = new URL(req.url!, "http://x");
    const p = u.pathname;
    if (mode.rateLimit === "403") return send(res, 403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) });
    if (mode.rateLimit === "429") return send(res, 429, { message: "slow down" }, { "retry-after": "7" });
    if (mode.echoAuth) return send(res, 500, { message: "boom", echoed: req.headers.authorization, also: GH_TOKEN });
    let m: RegExpExecArray | null;
    if (req.method === "GET" && p === "/repos/o/r/issues") {
      const label = u.searchParams.get("labels");
      const perPage = Math.min(Number(u.searchParams.get("per_page") ?? 30), 50);
      const page = Number(u.searchParams.get("page") ?? 1);
      const matching = issues.filter((i) => (i.labels as any[]).some((l) => l.name === label));
      const slice = mode.infinite ? Array.from({ length: perPage }, (_, k) => ({ number: page * 1000 + k, title: "x", labels: [{ name: label }] })) : matching.slice((page - 1) * perPage, page * perPage);
      const more = mode.infinite || page * perPage < matching.length;
      return send(res, 200, slice, more ? { link: `<${srv.url}/repos/o/r/issues?page=${page + 1}>; rel="next"` } : {});
    }
    if ((m = /^\/repos\/o\/r\/issues\/(\d+)\/comments$/.exec(p))) {
      const n = Number(m[1]);
      if (req.method === "GET") {
        const all = comments.get(n) ?? [];
        const perPage = Math.min(Number(u.searchParams.get("per_page") ?? 30), 100);
        const page = Number(u.searchParams.get("page") ?? 1);
        const more = page * perPage < all.length;
        return send(res, 200, all.slice((page - 1) * perPage, page * perPage), more ? { link: `<${srv.url}/x?page=${page + 1}>; rel="next"` } : {});
      }
      if (req.method === "POST") {
        const id = addComment(n, "factory-bot-user", body.body);
        return send(res, 201, comments.get(n)!.find((c) => c.id === id));
      }
    }
    if ((m = /^\/repos\/o\/r\/issues\/comments\/(\d+)$/.exec(p)) && req.method === "PATCH") {
      for (const list of comments.values()) {
        const c = list.find((x) => x.id === Number(m![1]));
        if (c) {
          c.body = body.body;
          return send(res, 200, c);
        }
      }
      return send(res, 404, { message: "Not Found" });
    }
    if ((m = /^\/repos\/o\/r\/issues\/(\d+)\/labels$/.exec(p)) && req.method === "POST") {
      const set = issueLabels.get(Number(m[1])) ?? new Set<string>();
      for (const l of body.labels) set.add(l);
      issueLabels.set(Number(m[1]), set);
      return send(res, 200, [...set].map((name) => ({ name })));
    }
    if ((m = /^\/repos\/o\/r\/issues\/(\d+)\/labels\/(.+)$/.exec(p)) && req.method === "DELETE") {
      const set = issueLabels.get(Number(m[1]));
      const name = decodeURIComponent(m[2]!);
      if (!set || !set.has(name)) return send(res, 404, { message: "Label does not exist" });
      set.delete(name);
      return send(res, 200, []);
    }
    return send(res, 404, { message: `no route ${req.method} ${p}` });
  });
  return Object.assign(srv, { issues, comments, issueLabels, mode, addComment });
}

const gh = (srv: FakeServer, over: Partial<Parameters<typeof createGithubAdapter>[0]> = {}) => createGithubAdapter({ repo: "o/r", tokenEnv: "GH_TOK", apiBase: srv.url, env: { GH_TOKEN_UNUSED: "x", GH_TOK: GH_TOKEN }, ...over });

/* ------------------------------------------------------------------ */
/* GitHub adapter                                                      */
/* ------------------------------------------------------------------ */

describe("github adapter", () => {
  let srv: GhFake;
  beforeEach(async () => {
    srv = await ghServer();
  });
  afterEach(async () => {
    await srv.close();
  });

  it("polls open issues with the intake label, skips pull requests, builds owner/name#n refs, sends a Bearer header", async () => {
    srv.issues.push(
      { number: 1, title: "Bug one", body: "it breaks", html_url: "https://github.com/o/r/issues/1", labels: [{ name: "factory" }, { name: "bug" }], updated_at: "2026-01-02T00:00:00Z" },
      { number: 2, title: "A PR", body: "x", labels: [{ name: "factory" }], pull_request: { url: "u" } },
      { number: 3, title: "Unlabelled", body: null, labels: [{ name: "other" }] },
      { number: 4, title: "No body", body: null, labels: [{ name: "factory" }] },
    );
    const items = await gh(srv).poll();
    expect(items.map((i) => i.ref)).toEqual(["o/r#1", "o/r#4"]);
    expect(items[0]).toMatchObject({ title: "Bug one", body: "it breaks", url: "https://github.com/o/r/issues/1", labels: ["factory", "bug"], updatedAt: "2026-01-02T00:00:00Z" });
    expect(items[1]!.body).toBe("");
    expect(srv.log[0]!.headers.authorization).toBe(`Bearer ${GH_TOKEN}`);
    expect(srv.log[0]!.path).toContain("labels=factory");
    expect(srv.log[0]!.path).toContain("state=open");
  });

  it("uses a custom intake label", async () => {
    srv.issues.push({ number: 9, title: "t", body: "b", labels: [{ name: "auto" }] });
    expect((await gh(srv, { intakeLabel: "auto" }).poll()).map((i) => i.ref)).toEqual(["o/r#9"]);
  });

  it("paginates with per_page=50 and the Link header", async () => {
    for (let n = 1; n <= 120; n++) srv.issues.push({ number: n, title: `t${n}`, body: "b", labels: [{ name: "factory" }] });
    const items = await gh(srv).poll();
    expect(items).toHaveLength(120);
    const pages = srv.log.map((l) => new URL(l.path, "http://x").searchParams);
    expect(pages.map((p) => p.get("page"))).toEqual(["1", "2", "3"]);
    expect(pages.every((p) => p.get("per_page") === "50")).toBe(true);
  });

  it("stops after 5 pages even if the server keeps advertising more", async () => {
    srv.mode.infinite = true;
    const items = await gh(srv).poll();
    expect(srv.log).toHaveLength(5);
    expect(items).toHaveLength(250);
  });

  it("creates the workpad comment once, then updates THE SAME comment by marker (never a second one)", async () => {
    srv.addComment(5, "human", "first human comment");
    const a = gh(srv);
    await a.postWorkpad("o/r#5", `${WORKPAD_MARKER}\nv1`);
    expect(srv.comments.get(5)).toHaveLength(2);
    const workpadId = srv.comments.get(5)![1]!.id;
    await a.postWorkpad("o/r#5", `${WORKPAD_MARKER}\nv2`);
    await a.postWorkpad("o/r#5", "v3 without marker given");
    const list = srv.comments.get(5)!;
    expect(list).toHaveLength(2);
    expect(list[1]!.id).toBe(workpadId);
    expect(list[1]!.body.startsWith(WORKPAD_MARKER)).toBe(true);
    expect(list[1]!.body).toContain("v3");
    expect(list[0]!.body).toBe("first human comment");
    expect(srv.log.filter((l) => l.method === "POST").length).toBe(1);
    expect(srv.log.filter((l) => l.method === "PATCH").length).toBe(2);
  });

  describe("readSignals", () => {
    it("parses slash commands: own line, quoted feedback, multi-line feedback, several per comment, case-insensitive", async () => {
      srv.addComment(7, "alice", "/approve");
      srv.addComment(7, "bob", 'thanks for the draft\n/reject "add error handling"\nand a retry test\n\n/resume');
      srv.addComment(7, "carol", "/Merged");
      srv.addComment(7, "dave", "/reject-merge build is red on windows\n/cancel too risky");
      const sig = await gh(srv).readSignals("o/r#7");
      expect(sig.map((s) => [s.kind, s.by, s.feedback])).toEqual([
        ["approve", "alice", undefined],
        ["reject", "bob", "add error handling\nand a retry test"],
        ["resume", "bob", undefined],
        ["merged", "carol", undefined],
        ["reject_merge", "dave", "build is red on windows"],
        ["cancel", "dave", "too risky"],
      ]);
      expect(sig[0]!.at).toMatch(/^2026-/);
      expect(sig[1]!.id).toBe(sig[2]!.id);
    });

    it("ignores bots, the workpad comment, quoted lines, fenced code, inline mentions and look-alike commands", async () => {
      srv.addComment(7, "dependabot[bot]", "/approve", "Bot");
      srv.addComment(7, "github-actions[bot]", "/approve", "User");
      srv.addComment(7, "x", `${WORKPAD_MARKER}\n/approve`);
      srv.addComment(7, "y", "> /approve\nplease /approve this\n/approved\n/rejectall\n```\n/cancel\n```");
      srv.addComment(7, "z", "no commands here");
      expect(await gh(srv).readSignals("o/r#7")).toEqual([]);
    });

    it("returns only comments newer than sinceId", async () => {
      const c1 = srv.addComment(7, "a", "/approve");
      const c2 = srv.addComment(7, "b", "/reject nope");
      const c3 = srv.addComment(7, "c", "/resume");
      const a = gh(srv);
      expect((await a.readSignals("o/r#7", String(c1))).map((s) => s.id)).toEqual([String(c2), String(c3)]);
      expect(await a.readSignals("o/r#7", String(c3))).toEqual([]);
    });
  });

  describe("setLabel", () => {
    it("adds a label and removes it; removing a missing label (404) is tolerated", async () => {
      const a = gh(srv);
      await a.setLabel("o/r#3", "needs-human", true);
      expect(srv.issueLabels.get(3)!.has("needs-human")).toBe(true);
      await a.setLabel("o/r#3", "needs-human", false);
      expect(srv.issueLabels.get(3)!.has("needs-human")).toBe(false);
      await expect(a.setLabel("o/r#3", "needs-human", false)).resolves.toBeUndefined();
    });

    it("surfaces real failures (adding on a broken route)", async () => {
      srv.mode.echoAuth = true;
      await expect(gh(srv).setLabel("o/r#3", "x", true)).rejects.toThrow(/HTTP 500/);
    });
  });

  describe("errors", () => {
    it("403 with exhausted quota -> IntakeError rate_limited with retryAfterMs from x-ratelimit-reset", async () => {
      srv.mode.rateLimit = "403";
      const e = await gh(srv).poll().catch((x) => x);
      expect(e).toBeInstanceOf(IntakeError);
      expect(e.kind).toBe("rate_limited");
      expect(e.retryAfterMs).toBeGreaterThan(60_000);
      expect(e.retryAfterMs).toBeLessThanOrEqual(121_000);
    });

    it("429 with Retry-After -> rate_limited, 7000 ms", async () => {
      srv.mode.rateLimit = "429";
      const e = await gh(srv).poll().catch((x) => x);
      expect(e).toMatchObject({ kind: "rate_limited", retryAfterMs: 7000, status: 429 });
    });

    it("a plain 404 is a normal http error with status and truncated body", async () => {
      const e2 = await createGithubAdapter({ repo: "o/missing", tokenEnv: "GH_TOK", apiBase: srv.url, env: { GH_TOK: GH_TOKEN } }).poll().catch((x) => x);
      expect(e2).toBeInstanceOf(IntakeError);
      expect(e2.kind).toBe("http");
      expect(e2.message).toContain("HTTP 404");
      expect(e2.message.length).toBeLessThan(500);
    });

    it("missing token env: clear error naming the VARIABLE only, and no request is sent", async () => {
      const a = createGithubAdapter({ repo: "o/r", tokenEnv: "MY_GH_TOKEN_VAR", apiBase: srv.url, env: {} });
      const e = await a.poll().catch((x) => x);
      expect(e).toBeInstanceOf(IntakeError);
      expect(e.kind).toBe("config");
      expect(e.message).toContain("MY_GH_TOKEN_VAR");
      expect(srv.log).toHaveLength(0);
    });

    it("reads the token at call time (set after the adapter was created)", async () => {
      const env: Record<string, string | undefined> = {};
      const a = createGithubAdapter({ repo: "o/r", tokenEnv: "LATE", apiBase: srv.url, env });
      await expect(a.poll()).rejects.toThrow(/LATE/);
      env.LATE = GH_TOKEN;
      await expect(a.poll()).resolves.toEqual([]);
    });

    it("never leaks the token, even when the server echoes the Authorization header into the error body", async () => {
      srv.mode.echoAuth = true;
      const e = await gh(srv).poll().catch((x) => x);
      expect(e).toBeInstanceOf(IntakeError);
      expect(e.message).toContain("HTTP 500");
      expect(e.message).not.toContain(GH_TOKEN);
      expect(JSON.stringify(e)).not.toContain(GH_TOKEN);
      expect(String(e.stack)).not.toContain(GH_TOKEN);
    });

    it("scrubs the token from network errors thrown by fetch", async () => {
      const a = createGithubAdapter({
        repo: "o/r",
        tokenEnv: "GH_TOK",
        env: { GH_TOK: GH_TOKEN },
        fetch: async () => {
          throw new Error(`connect ECONNREFUSED while sending Authorization: Bearer ${GH_TOKEN}`);
        },
      });
      const e = await a.poll().catch((x) => x);
      expect(e.kind).toBe("network");
      expect(e.message).not.toContain(GH_TOKEN);
    });

    it("rejects malformed repo and refs", async () => {
      expect(() => createGithubAdapter({ repo: "nope", tokenEnv: "X" })).toThrow(/owner\/name/);
      await expect(gh(srv).readSignals("o/r-3")).rejects.toThrow(/bad issue ref/);
      await expect(gh(srv).readSignals("other/repo#3")).rejects.toThrow(/different repo/);
    });
  });
});

describe("parseCommands", () => {
  const meta = { by: "u", at: "t", id: "1" };
  it("handles CRLF bodies and unicode quotes", () => {
    const s = parseCommands("/reject “make it faster”\r\n/approve", meta);
    expect(s.map((x) => [x.kind, x.feedback])).toEqual([["reject", "make it faster"], ["approve", undefined]]);
  });
  it("/reject without feedback yields a signal with no feedback", () => {
    expect(parseCommands("/reject", meta)).toEqual([{ kind: "reject", by: "u", at: "t", id: "1" }]);
  });
});

/* ------------------------------------------------------------------ */
/* Jira adapter                                                        */
/* ------------------------------------------------------------------ */

const JIRA_TOKEN = "jira-api-token-ABCDEF123456";
const JIRA_EMAIL = "bot@acme.test";
const JIRA_BLOB = Buffer.from(`${JIRA_EMAIL}:${JIRA_TOKEN}`).toString("base64");

const adf = (...blocks: any[]) => ({ type: "doc", version: 1, content: blocks });
const para = (...inl: any[]) => ({ type: "paragraph", content: inl });
const txt = (t: string) => ({ type: "text", text: t });

interface JiraFake extends FakeServer {
  issues: any[];
  comments: Map<string, any[]>;
  mode: { legacy?: boolean; echoAuth?: boolean; pageSize?: number };
}
async function jiraServer(): Promise<JiraFake> {
  const issues: any[] = [];
  const comments = new Map<string, any[]>();
  const mode: JiraFake["mode"] = {};
  let nextId = 10000;
  const srv = await listen((req, res, body) => {
    const u = new URL(req.url!, "http://x");
    const p = u.pathname;
    if (mode.echoAuth) return send(res, 500, { errorMessages: [`bad: ${req.headers.authorization} / ${JIRA_BLOB} / ${JIRA_TOKEN}`] });
    const size = mode.pageSize ?? 50;
    if (req.method === "GET" && p === "/rest/api/3/search/jql") {
      if (mode.legacy) return send(res, 404, { errorMessages: ["gone"] });
      const start = Number(u.searchParams.get("nextPageToken") ?? 0);
      const slice = issues.slice(start, start + size);
      const last = start + size >= issues.length;
      return send(res, 200, { issues: slice, ...(last ? { isLast: true } : { nextPageToken: String(start + size) }) });
    }
    if (req.method === "GET" && p === "/rest/api/3/search") {
      const start = Number(u.searchParams.get("startAt") ?? 0);
      return send(res, 200, { issues: issues.slice(start, start + size), total: issues.length, startAt: start });
    }
    let m: RegExpExecArray | null;
    if ((m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment$/.exec(p))) {
      const key = m[1]!;
      if (req.method === "GET") {
        const all = comments.get(key) ?? [];
        const start = Number(u.searchParams.get("startAt") ?? 0);
        return send(res, 200, { comments: all.slice(start, start + 100), total: all.length, startAt: start });
      }
      if (req.method === "POST") {
        const c = { id: String(++nextId), body: body.body, created: "2026-01-01T00:00:00.000+0000", author: { displayName: "factory", accountId: "acc-factory", accountType: "app" } };
        comments.set(key, [...(comments.get(key) ?? []), c]);
        return send(res, 201, c);
      }
    }
    if ((m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment\/(\d+)$/.exec(p)) && req.method === "PUT") {
      const c = (comments.get(m[1]!) ?? []).find((x) => x.id === m![2]);
      if (!c) return send(res, 404, {});
      c.body = body.body;
      return send(res, 200, c);
    }
    if ((m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/.exec(p)) && req.method === "PUT") return send(res, 204, undefined);
    return send(res, 404, { errorMessages: [`no route ${req.method} ${p}`] });
  });
  return Object.assign(srv, { issues, comments, mode });
}
const addJiraComment = (srv: JiraFake, key: string, author: any, body: unknown): string => {
  const list = srv.comments.get(key) ?? [];
  const id = String(20000 + list.length + 1);
  list.push({ id, body, created: "2026-02-01T10:00:00.000+0000", author });
  srv.comments.set(key, list);
  return id;
};

describe("jira adapter", () => {
  let srv: JiraFake;
  beforeEach(async () => {
    srv = await jiraServer();
  });
  afterEach(async () => {
    await srv.close();
  });
  const jira = (over: Partial<Parameters<typeof createJiraAdapter>[0]> = {}) =>
    createJiraAdapter({ baseUrl: srv.url, projectKey: "PROJ", tokenEnv: "J_TOK", emailEnv: "J_MAIL", env: { J_TOK: JIRA_TOKEN, J_MAIL: JIRA_EMAIL }, ...over });

  it("searches with the default JQL, maps issues (ADF description flattened), uses Basic auth email:token", async () => {
    srv.issues.push({ key: "PROJ-1", fields: { summary: "Fix login", description: adf(para(txt("Login "), txt("fails"))), labels: ["factory", "bug"], updated: "2026-01-01T00:00:00.000+0000" } });
    const items = await jira().poll();
    expect(items).toEqual([{ ref: "PROJ-1", title: "Fix login", body: "Login fails", url: `${srv.url}/browse/PROJ-1`, labels: ["factory", "bug"], updatedAt: "2026-01-01T00:00:00.000+0000" }]);
    const req = srv.log[0]!;
    expect(req.headers.authorization).toBe(`Basic ${JIRA_BLOB}`);
    const jql = new URL(req.path, "http://x").searchParams.get("jql");
    expect(jql).toBe("project = PROJ AND labels = factory AND statusCategory != Done");
  });

  it("uses Bearer when no emailEnv is given, and a custom JQL", async () => {
    await jira({ emailEnv: undefined, jql: "project = PROJ AND labels = auto" }).poll();
    expect(srv.log[0]!.headers.authorization).toBe(`Bearer ${JIRA_TOKEN}`);
    expect(new URL(srv.log[0]!.path, "http://x").searchParams.get("jql")).toBe("project = PROJ AND labels = auto");
  });

  it("follows nextPageToken across pages", async () => {
    srv.mode.pageSize = 2;
    for (let i = 1; i <= 5; i++) srv.issues.push({ key: `PROJ-${i}`, fields: { summary: `s${i}`, description: null, labels: [] } });
    const items = await jira().poll();
    expect(items.map((i) => i.ref)).toEqual(["PROJ-1", "PROJ-2", "PROJ-3", "PROJ-4", "PROJ-5"]);
    expect(items[0]!.body).toBe("");
  });

  it("falls back to the legacy /search endpoint when /search/jql is not available", async () => {
    srv.mode.legacy = true;
    srv.mode.pageSize = 2;
    for (let i = 1; i <= 3; i++) srv.issues.push({ key: `PROJ-${i}`, fields: { summary: `s${i}`, description: "plain text desc", labels: [] } });
    const items = await jira().poll();
    expect(items.map((i) => i.ref)).toEqual(["PROJ-1", "PROJ-2", "PROJ-3"]);
    expect(items[0]!.body).toBe("plain text desc");
    expect(srv.log.some((l) => l.path.startsWith("/rest/api/3/search?"))).toBe(true);
  });

  describe("adfToText", () => {
    it("flattens paragraphs, headings, hard breaks, mentions, nested lists and code blocks", () => {
      const doc = adf(
        { type: "heading", attrs: { level: 2 }, content: [txt("Steps")] },
        para(txt("Hi "), { type: "mention", attrs: { id: "1", text: "@Ann" } }, txt(","), { type: "hardBreak" }, txt("please look")),
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [para(txt("first")), { type: "bulletList", content: [{ type: "listItem", content: [para(txt("nested a"))] }, { type: "listItem", content: [para(txt("nested b"))] }] }] },
            { type: "listItem", content: [para(txt("second"))] },
          ],
        },
        { type: "orderedList", content: [{ type: "listItem", content: [para(txt("one"))] }, { type: "listItem", content: [para(txt("two"))] }] },
        { type: "codeBlock", attrs: { language: "js" }, content: [txt("const a = 1;\nconsole.log(a);")] },
      );
      expect(adfToText(doc)).toBe(
        ["Steps", "", "Hi @Ann,", "please look", "", "- first", "  - nested a", "  - nested b", "- second", "", "1. one", "2. two", "", "```js", "const a = 1;", "console.log(a);", "```"].join("\n"),
      );
    });
    it("is total: null, strings, junk and unknown nodes never throw", () => {
      expect(adfToText(null)).toBe("");
      expect(adfToText("raw")).toBe("raw");
      expect(adfToText(42)).toBe("");
      expect(adfToText({ type: "doc", content: [{ type: "weirdBlock", content: [para(txt("inner"))] }] })).toBe("inner");
    });
  });

  it("posts ONE workpad comment (marker in its text) and updates it via PUT /comment/{id}", async () => {
    const a = jira();
    addJiraComment(srv, "PROJ-1", { displayName: "Alice", accountId: "acc-a", accountType: "atlassian" }, adf(para(txt("hello"))));
    await a.postWorkpad("PROJ-1", `${WORKPAD_MARKER}\n## Title\n- one\n- two\nplain`);
    expect(srv.comments.get("PROJ-1")).toHaveLength(2);
    const id = srv.comments.get("PROJ-1")![1].id;
    expect(adfToText(srv.comments.get("PROJ-1")![1].body)).toContain(WORKPAD_MARKER);
    await a.postWorkpad("PROJ-1", `${WORKPAD_MARKER}\n## Title\n- changed`);
    expect(srv.comments.get("PROJ-1")).toHaveLength(2);
    expect(srv.comments.get("PROJ-1")![1].id).toBe(id);
    expect(adfToText(srv.comments.get("PROJ-1")![1].body)).toContain("changed");
    const put = srv.log.find((l) => l.method === "PUT")!;
    expect(put.path).toBe(`/rest/api/3/issue/PROJ-1/comment/${id}`);
    expect(put.body.body.type).toBe("doc");
  });

  it("reads slash commands from ADF comments; ignores app authors and the workpad; honours sinceId; carries byId", async () => {
    const human = { displayName: "Alice A", accountId: "acc-a", accountType: "atlassian" };
    const c1 = addJiraComment(srv, "PROJ-1", human, adf(para(txt("/approve"))));
    addJiraComment(srv, "PROJ-1", { displayName: "Bot", accountId: "acc-b", accountType: "app" }, adf(para(txt("/approve"))));
    addJiraComment(srv, "PROJ-1", human, adf(para(txt(WORKPAD_MARKER)), para(txt("/approve"))));
    const c4 = addJiraComment(srv, "PROJ-1", human, adf(para(txt("/reject "), txt("tighten the spec")), para(txt("/resume"))));
    const a = jira();
    const all = await a.readSignals("PROJ-1");
    expect(all.map((s) => [s.kind, s.by, s.byId, s.feedback])).toEqual([
      ["approve", "Alice A", "acc-a", undefined],
      ["reject", "Alice A", "acc-a", "tighten the spec"],
      ["resume", "Alice A", "acc-a", undefined],
    ]);
    expect((await a.readSignals("PROJ-1", c1)).map((s) => s.id)).toEqual([c4, c4]);
    expect(await a.readSignals("PROJ-1", c4)).toEqual([]);
  });

  it("setLabel uses PUT issue update add/remove", async () => {
    const a = jira();
    await a.setLabel("PROJ-1", "needs-human", true);
    await a.setLabel("PROJ-1", "needs-human", false);
    const puts = srv.log.filter((l) => l.method === "PUT");
    expect(puts.map((p) => p.body)).toEqual([{ update: { labels: [{ add: "needs-human" }] } }, { update: { labels: [{ remove: "needs-human" }] } }]);
  });

  it("never leaks token / basic blob in errors; missing env names the variable only", async () => {
    srv.mode.echoAuth = true;
    const e = await jira().poll().catch((x) => x);
    expect(e).toBeInstanceOf(IntakeError);
    for (const secret of [JIRA_TOKEN, JIRA_BLOB, JIRA_EMAIL]) expect(e.message).not.toContain(secret);
    srv.log.length = 0;
    const e2 = await createJiraAdapter({ baseUrl: srv.url, projectKey: "PROJ", tokenEnv: "NOPE_TOKEN", env: {} }).poll().catch((x) => x);
    expect(e2.kind).toBe("config");
    expect(e2.message).toContain("NOPE_TOKEN");
    const e3 = await createJiraAdapter({ baseUrl: srv.url, projectKey: "PROJ", tokenEnv: "J_TOK", emailEnv: "NOPE_MAIL", env: { J_TOK: JIRA_TOKEN } }).poll().catch((x) => x);
    expect(e3.message).toContain("NOPE_MAIL");
    expect(e3.message).not.toContain(JIRA_TOKEN);
    expect(srv.log).toHaveLength(0);
  });

  it("429 -> rate_limited with Retry-After", async () => {
    const limited = await listen((_req, res) => send(res, 429, {}, { "retry-after": "3" }));
    try {
      const e = await createJiraAdapter({ baseUrl: limited.url, projectKey: "PROJ", tokenEnv: "T", env: { T: "x-token-1234" } }).poll().catch((x) => x);
      expect(e).toMatchObject({ kind: "rate_limited", retryAfterMs: 3000 });
    } finally {
      await limited.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* renderWorkpad                                                       */
/* ------------------------------------------------------------------ */

function mkWo(state: WoState, over: Partial<WorkOrder> = {}): WorkOrder {
  return {
    id: "wo_abc123",
    parentId: null,
    repoId: "client",
    title: "Fix slugify punctuation",
    intent: "intent text",
    source: { adapter: "github", ref: "o/r#1" },
    kind: "bug",
    size: "s",
    state,
    resumeState: null,
    escalationReason: null,
    counters: { rework: 0, integrationRetries: 0, testAuthorRetries: 0, specRevisions: 0 },
    version: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}
const ev = (seq: number, type: string, from: WoState | null, to: WoState | null, payload: Record<string, unknown> = {}): EventRecord => ({ id: seq, woId: "wo_abc123", seq, type, fromState: from, toState: to, actor: "system", payload, at: `2026-01-01T00:00:${String(seq % 60).padStart(2, "0")}.000Z` });
const noUsage = { tokensIn: 0, tokensOut: 0, usd: 0 };

describe("renderWorkpad", () => {
  const base = (state: WoState, extra: Partial<Parameters<typeof renderWorkpad>[0]> = {}) => renderWorkpad({ wo: mkWo(state), events: [], artifacts: [], usage: noUsage, ...extra });

  it("starts with the hidden marker and shows a status line", () => {
    const md = base("triage");
    expect(md.split("\n")[0]).toBe(WORKPAD_MARKER);
    expect(md).toMatch(/Status: `triage`/);
    expect(md).toContain("wo_abc123");
  });

  it.each<[WoState, string[]]>([
    ["awaiting_spec_approval", ["`/approve`", "`/reject <what to change>`"]],
    ["awaiting_decomposition_approval", ["`/approve`", "`/reject <what to change>`"]],
    ["awaiting_merge", ["`/merged`", "`/reject-merge <what is wrong>`"]],
    ["escalated", ["`/resume`", "`/cancel`"]],
  ])("%s tells the human the exact commands", (state, cmds) => {
    const md = base(state, { wo: mkWo(state, { escalationReason: "task t1 failed: boom" }) });
    for (const c of cmds) expect(md).toContain(c);
  });

  it("escalated shows reason and hint; awaiting_merge shows the delivered branch and receipt", () => {
    const esc = base("escalated", { wo: mkWo("escalated", { escalationReason: "spec has open questions: which db?" }), escalationHint: "answer the question in a comment" });
    expect(esc).toContain("which db?");
    expect(esc).toContain("answer the question in a comment");
    const merge = base("awaiting_merge", { events: [ev(1, "delivered", "delivering", "awaiting_merge", { branch: "factory-delivery/wo_abc123", headSha: "abc" })], receiptSummary: "gates 5/5 passed" });
    expect(merge).toContain("factory-delivery/wo_abc123");
    expect(merge).toContain("gates 5/5 passed");
  });

  it("working states ask for nothing; terminal states say so", () => {
    expect(base("implementing")).toMatch(/Nothing to do right now/);
    expect(base("implementing")).not.toContain("`/approve`");
    expect(base("done")).toContain("Nothing to do.");
  });

  it("timeline keeps only the last 12 events and says how many were omitted", () => {
    const events = Array.from({ length: 20 }, (_, i) => ev(i + 1, `evt_${i + 1}`, null, null));
    const md = base("implementing", { events });
    expect(md).toContain("evt_20");
    expect(md).toContain("evt_9 ");
    expect(md).not.toContain("evt_8 ");
    expect(md).toContain("(8 earlier events omitted)");
  });

  it("cost: n/a only when nothing was spent; dollars when priced; unpriced usage is labelled", () => {
    expect(base("triage")).toMatch(/Cost: n\/a \(nothing spent yet\)/);
    const priced = base("triage", { usage: { tokensIn: 1000, tokensOut: 200, usd: 0.1234 } });
    expect(priced).toContain("$0.12");
    expect(priced).not.toContain("n/a");
    expect(base("triage", { usage: { tokensIn: 1000, tokensOut: 200, usd: 0 } })).toMatch(/Cost: n\/a, unpriced models \(1000 in \/ 200 out tokens\)/);
  });

  it("is bounded (< 6000 chars) with the marker intact, whatever the inputs", () => {
    const huge = "x".repeat(50_000);
    const md = renderWorkpad({
      wo: mkWo("escalated", { title: huge, escalationReason: huge }),
      events: Array.from({ length: 500 }, (_, i) => ev(i + 1, "t".repeat(200), "triage", "spec_drafting")),
      artifacts: Array.from({ length: 300 }, (_, i) => ({ kind: `kind_${i}_${"k".repeat(40)}`, version: i })),
      usage: { tokensIn: 1, tokensOut: 1, usd: 1 },
      receiptSummary: huge,
      escalationHint: huge,
    });
    expect(md.length).toBeLessThan(6000);
    expect(md.startsWith(WORKPAD_MARKER)).toBe(true);
  });

  it("cannot be used to smuggle a slash command (feedback/reason/title never start a line with /)", () => {
    const md = renderWorkpad({ wo: mkWo("escalated", { title: "t\n/approve", escalationReason: "r\n/approve\n/merged" }), events: [], artifacts: [], usage: noUsage, receiptSummary: "x\n/approve", escalationHint: "h\n/cancel" });
    expect(parseCommands(md, { by: "u", at: "", id: "1" })).toEqual([]);
  });

  it("is deterministic and lists the latest version per artifact kind", () => {
    const input = { wo: mkWo("planning"), events: [ev(1, "started", "created", "triage")], artifacts: [{ kind: "spec", version: 1 }, { kind: "spec", version: 2 }, { kind: "triage", version: 1 }], usage: noUsage };
    expect(renderWorkpad(input)).toBe(renderWorkpad(input));
    expect(renderWorkpad(input)).toContain("spec v2, triage v1");
  });
});

/* ------------------------------------------------------------------ */
/* syncIntake                                                          */
/* ------------------------------------------------------------------ */

interface FakeAdapter extends IntakeAdapter {
  items: IntakeItem[];
  signals: Map<string, ApprovalSignal[]>;
  posts: { ref: string; md: string }[];
  labelCalls: { ref: string; label: string; on: boolean }[];
  readCalls: { ref: string; sinceId?: string }[];
  fail: { poll?: Error; read?: Map<string, Error>; post?: Error; label?: Error };
  push: (ref: string, by: string, kind: ApprovalSignal["kind"], extra?: Partial<ApprovalSignal>) => string;
}

function fakeAdapter(name: "github" | "jira" = "github"): FakeAdapter {
  let seq = 100;
  const a: FakeAdapter = {
    name,
    items: [],
    signals: new Map(),
    posts: [],
    labelCalls: [],
    readCalls: [],
    fail: {},
    async poll() {
      if (a.fail.poll) throw a.fail.poll;
      return a.items;
    },
    async postWorkpad(ref, md) {
      if (a.fail.post) throw a.fail.post;
      a.posts.push({ ref, md });
    },
    async readSignals(ref, sinceId) {
      a.readCalls.push({ ref, ...(sinceId !== undefined ? { sinceId } : {}) });
      const err = a.fail.read?.get(ref);
      if (err) throw err;
      return (a.signals.get(ref) ?? []).filter((s) => sinceId === undefined || Number(s.id) > Number(sinceId));
    },
    async setLabel(ref, label, on) {
      if (a.fail.label) throw a.fail.label;
      a.labelCalls.push({ ref, label, on });
    },
    push(ref, by, kind, extra = {}) {
      const id = String(++seq);
      a.signals.set(ref, [...(a.signals.get(ref) ?? []), { kind, by, at: "2026-01-01T00:00:00Z", id, ...extra }]);
      return id;
    },
  };
  return a;
}

const item = (ref: string, over: Partial<IntakeItem> = {}): IntakeItem => ({ ref, title: `Title ${ref}`, body: `Body of ${ref}`, url: `https://t/${ref}`, labels: ["factory"], ...over });

describe("syncIntake", () => {
  let fx: Fixture;
  beforeEach(async () => {
    fx = await makeFixture();
  });
  afterEach(() => fx.cleanup());

  const wos = (adapter = "github") => fx.store.listWorkOrders().filter((w) => w.source.adapter === adapter);
  const tr = (id: string, type: any, payload: Record<string, unknown> = {}) => fx.store.applyTransition(id, type, payload);
  /** Drive a freshly created work order to a given waypoint via legal events. */
  function driveTo(id: string, target: "awaiting_spec_approval" | "awaiting_merge" | "escalated" | "awaiting_decomposition_approval", specVersions = 1): void {
    tr(id, "started");
    if (target === "awaiting_decomposition_approval") {
      tr(id, "triage_completed", { kind: "module", size: "xl", route: "decompose" });
      return;
    }
    tr(id, "triage_completed", { kind: "bug", size: "s", route: "single" });
    if (target === "escalated") {
      tr(id, "spec_has_open_questions", { questions: ["which db?"] });
      return;
    }
    for (let v = 1; v <= specVersions; v++) fx.store.putArtifact(id, "spec", { summary: `spec v${v}` });
    tr(id, "spec_drafted", { specVersion: specVersions });
    if (target === "awaiting_spec_approval") return;
    tr(id, "spec_approved", { by: "x", specVersion: specVersions });
    tr(id, "tests_authored", { testFiles: ["t.test.js"] });
    tr(id, "exploration_completed", { skipped: true });
    tr(id, "plan_validated", { taskCount: 1 });
    tr(id, "implementation_completed", { tasks: 1 });
    tr(id, "integration_passed");
    tr(id, "review_passed");
    tr(id, "delivered", { branch: "factory-delivery/x", headSha: "abc123" });
  }
  const sync = (adapters: IntakeAdapter[], extra: Record<string, unknown> = {}) => syncIntake(fx.deps, adapters, { repoId: "client", ...extra });

  it("creates work orders for new tickets, idempotently across passes (title, body as intent, source, intake artifact)", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1"), item("o/r#2", { body: "   ", title: "Only a title" })];
    const r1 = await sync([a]);
    expect(r1.created).toHaveLength(2);
    expect(r1.errors).toEqual([]);
    const [w1, w2] = wos();
    expect(w1).toMatchObject({ title: "Title o/r#1", intent: "Body of o/r#1", repoId: "client", source: { adapter: "github", ref: "o/r#1" }, state: "created" });
    expect(w2!.intent).toBe("Only a title");
    const art = fx.store.getArtifact<IntakeArtifact>(w1!.id, INTAKE_ARTIFACT)!.body;
    expect(art).toMatchObject({ adapter: "github", ref: "o/r#1", url: "https://t/o/r#1" });

    const r2 = await sync([a]);
    expect(r2.created).toEqual([]);
    expect(wos()).toHaveLength(2);
    a.items.push(item("o/r#3"));
    expect((await sync([a])).created).toHaveLength(1);
    expect(wos()).toHaveLength(3);
  });

  it("does not re-create a ticket whose work order is already terminal, and keeps adapters apart", async () => {
    const a = fakeAdapter("github");
    const j = fakeAdapter("jira");
    a.items = [item("o/r#1")];
    j.items = [item("PROJ-1")];
    await sync([a, j]);
    expect(wos("github")).toHaveLength(1);
    expect(wos("jira")).toHaveLength(1);
    tr(wos("github")[0]!.id, "cancel", { by: "me" });
    expect((await sync([a, j])).created).toEqual([]);
  });

  it("approve at awaiting_spec_approval drives spec_approved with the LATEST spec version, actor human, by = signal.by", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    const id = wos()[0]!.id;
    driveTo(id, "awaiting_spec_approval", 2);
    a.push("o/r#1", "alice", "approve");
    const r = await sync([a]);
    expect(r.transitions).toEqual([{ woId: id, event: "spec_approved" }]);
    expect(fx.store.getWorkOrder(id)!.state).toBe("test_authoring");
    const e = fx.store.listEvents(id).filter((x) => x.type === "spec_approved").pop()!;
    expect(e).toMatchObject({ actor: "human", payload: { by: "alice", specVersion: 2 } });
  });

  it("approve at awaiting_decomposition_approval -> decomposition_approved; reject -> decomposition_rejected", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1"), item("o/r#2")];
    await sync([a]);
    const [w1, w2] = wos();
    driveTo(w1!.id, "awaiting_decomposition_approval");
    driveTo(w2!.id, "awaiting_decomposition_approval");
    a.push("o/r#1", "lead", "approve");
    a.push("o/r#2", "lead", "reject", { feedback: "split by module" });
    const r = await sync([a]);
    expect(r.transitions).toEqual([{ woId: w1!.id, event: "decomposition_approved" }, { woId: w2!.id, event: "decomposition_rejected" }]);
    expect(fx.store.getWorkOrder(w1!.id)!.state).toBe("split");
    expect(fx.store.getWorkOrder(w2!.id)!.state).toBe("triage");
  });

  it("reject needs feedback (warning, no transition); with feedback it redrafts", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    const id = wos()[0]!.id;
    driveTo(id, "awaiting_spec_approval");
    a.push("o/r#1", "bob", "reject");
    const r1 = await sync([a]);
    expect(r1.transitions).toEqual([]);
    expect(r1.warnings.join("\n")).toMatch(/feedback is required/);
    expect(fx.store.getWorkOrder(id)!.state).toBe("awaiting_spec_approval");
    a.push("o/r#1", "bob", "reject", { feedback: "add AC for empty input" });
    const r2 = await sync([a]);
    expect(r2.transitions).toEqual([{ woId: id, event: "spec_rejected" }]);
    expect(fx.store.listEvents(id).pop()!.payload).toMatchObject({ by: "bob", feedback: "add AC for empty input" });
  });

  it("maps merged / reject_merge / resume / cancel", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1"), item("o/r#2"), item("o/r#3"), item("o/r#4")];
    await sync([a]);
    const [m, rm, esc, can] = wos();
    driveTo(m!.id, "awaiting_merge");
    driveTo(rm!.id, "awaiting_merge");
    driveTo(esc!.id, "escalated");
    driveTo(can!.id, "awaiting_spec_approval");
    a.push("o/r#1", "dev", "merged");
    a.push("o/r#2", "dev", "reject_merge", { feedback: "tests are flaky" });
    a.push("o/r#3", "dev", "resume");
    a.push("o/r#4", "dev", "cancel", { feedback: "not needed" });
    const r = await sync([a]);
    expect(r.warnings).toEqual([]);
    expect(r.transitions.map((t) => t.event).sort()).toEqual(["cancel", "merge_rejected", "merged", "resume"]);
    expect(fx.store.getWorkOrder(m!.id)!.state).toBe("done");
    expect(fx.store.getWorkOrder(rm!.id)!.state).toBe("implementing");
    expect(fx.store.getWorkOrder(esc!.id)!.state).toBe("spec_drafting"); // back to the state it escalated from
    expect(fx.store.getWorkOrder(can!.id)!.state).toBe("cancelled");
    expect(fx.store.listEvents(can!.id).pop()!.payload).toMatchObject({ by: "dev", reason: "not needed" });
  });

  it("an illegal signal is ignored with a warning, never throws, and lastSignalId still advances (no repeat warning)", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    const id = wos()[0]!.id;
    driveTo(id, "awaiting_spec_approval");
    const sid = a.push("o/r#1", "eve", "merged");
    const r1 = await sync([a]);
    expect(r1.transitions).toEqual([]);
    expect(r1.warnings).toHaveLength(1);
    expect(r1.warnings[0]).toMatch(/\/merged.*eve.*not awaiting merge/);
    expect(fx.store.getWorkOrder(id)!.state).toBe("awaiting_spec_approval");
    expect(fx.store.getArtifact<IntakeArtifact>(id, INTAKE_ARTIFACT)!.body.lastSignalId).toBe(sid);
    const r2 = await sync([a]);
    expect(r2.warnings).toEqual([]);
    expect(a.readCalls.at(-1)).toEqual({ ref: "o/r#1", sinceId: sid });
  });

  it("an early /approve (before the spec gate) is ignored, a later one works; two signals in one pass apply in order", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    const id = wos()[0]!.id;
    a.push("o/r#1", "amy", "approve"); // state is `created`
    expect((await sync([a])).warnings).toHaveLength(1);
    driveTo(id, "awaiting_spec_approval");
    a.push("o/r#1", "amy", "approve");
    a.push("o/r#1", "amy", "approve"); // second one lands in test_authoring -> ignored
    const r = await sync([a]);
    expect(r.transitions).toEqual([{ woId: id, event: "spec_approved" }]);
    expect(r.warnings).toHaveLength(1);
  });

  it("allowedUsers: others are ignored with a warning (case-insensitive match; jira byId counts)", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    const id = wos()[0]!.id;
    driveTo(id, "awaiting_spec_approval");
    a.push("o/r#1", "mallory", "approve");
    const r1 = await sync([a], { allowedUsers: ["Alice"] });
    expect(r1.transitions).toEqual([]);
    expect(r1.warnings[0]).toMatch(/not in allowedUsers/);
    expect(fx.store.getWorkOrder(id)!.state).toBe("awaiting_spec_approval");
    a.push("o/r#1", "Display Name", "approve", { byId: "acc-123" });
    const r2 = await sync([a], { allowedUsers: ["ALICE", "acc-123"] });
    expect(r2.transitions).toEqual([{ woId: id, event: "spec_approved" }]);
    expect(fx.store.listEvents(id).pop()!.payload).toMatchObject({ by: "Display Name" });
  });

  it("without allowedUsers anyone can approve (documented default)", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    const id = wos()[0]!.id;
    driveTo(id, "awaiting_spec_approval");
    a.push("o/r#1", "random-stranger", "approve");
    expect((await sync([a])).transitions).toHaveLength(1);
  });

  it("posts the workpad only when it changed; the intake artifact does not churn", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    const r1 = await sync([a]);
    expect(a.posts).toHaveLength(1);
    expect(r1.posted).toEqual(wos().map((w) => w.id));
    expect(a.posts[0]!.md.startsWith(WORKPAD_MARKER)).toBe(true);
    await sync([a]);
    await sync([a]);
    expect(a.posts).toHaveLength(1);
    const id = wos()[0]!.id;
    expect(fx.store.listArtifacts(id, INTAKE_ARTIFACT).length).toBeLessThanOrEqual(2); // created + (hash/labels) once
    const versions = fx.store.listArtifacts(id, INTAKE_ARTIFACT).length;
    tr(id, "started");
    const r4 = await sync([a]);
    expect(r4.posted).toEqual([id]);
    expect(a.posts).toHaveLength(2);
    expect(a.posts[1]!.md).toContain("`triage`");
    await sync([a]);
    expect(a.posts).toHaveLength(2);
    expect(fx.store.listArtifacts(id, INTAKE_ARTIFACT).length).toBe(versions + 1);
  });

  it("a failed workpad post is retried on the next pass (hash not stored)", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    a.fail.post = new Error("github down");
    const r1 = await sync([a]);
    expect(r1.errors).toEqual([{ adapter: "github", message: expect.stringContaining("github down") }]);
    expect(r1.posted).toEqual([]);
    a.fail.post = undefined;
    const r2 = await sync([a]);
    expect(r2.posted).toHaveLength(1);
    expect(r2.errors).toEqual([]);
  });

  it("toggles needs-human at human gates / escalation and factory-done on done; terminal work orders stop costing calls", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    const id = wos()[0]!.id;
    expect(a.labelCalls).toEqual([]); // `created` needs no human, nothing to switch off

    driveTo(id, "awaiting_spec_approval");
    await sync([a]);
    expect(a.labelCalls).toEqual([{ ref: "o/r#1", label: "needs-human", on: true }]);
    await sync([a]);
    expect(a.labelCalls).toHaveLength(1); // unchanged -> no call

    a.push("o/r#1", "alice", "approve");
    await sync([a]);
    expect(a.labelCalls.at(-1)).toEqual({ ref: "o/r#1", label: "needs-human", on: false });

    // run to awaiting_merge then merge
    tr(id, "tests_authored", { testFiles: ["t"] });
    tr(id, "exploration_completed", { skipped: true });
    tr(id, "plan_validated", { taskCount: 1 });
    tr(id, "implementation_completed", { tasks: 1 });
    tr(id, "integration_passed");
    tr(id, "review_passed");
    tr(id, "delivered", { branch: "factory-delivery/x", headSha: "abc" });
    await sync([a]);
    expect(a.labelCalls.at(-1)).toEqual({ ref: "o/r#1", label: "needs-human", on: true });
    expect(a.posts.at(-1)!.md).toContain("`/merged`");
    a.push("o/r#1", "alice", "merged");
    await sync([a]);
    expect(a.labelCalls.slice(-2)).toEqual([
      { ref: "o/r#1", label: "needs-human", on: false },
      { ref: "o/r#1", label: "factory-done", on: true },
    ]);
    expect(fx.store.getWorkOrder(id)!.state).toBe("done");
    expect(fx.store.getArtifact<IntakeArtifact>(id, INTAKE_ARTIFACT)!.body.final).toBe(true);

    const calls = a.readCalls.length;
    const posts = a.posts.length;
    await sync([a]);
    expect(a.readCalls.length).toBe(calls); // finalized: not even polled for signals
    expect(a.posts.length).toBe(posts);
  });

  it("escalation sets needs-human and the workpad carries the reason", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    driveTo(wos()[0]!.id, "escalated");
    await sync([a]);
    expect(a.labelCalls).toEqual([{ ref: "o/r#1", label: "needs-human", on: true }]);
    expect(a.posts.at(-1)!.md).toContain("which db?");
    expect(a.posts.at(-1)!.md).toContain("`/resume`");
  });

  it("a failing label call is retried next pass and recorded as an error", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    driveTo(wos()[0]!.id, "awaiting_spec_approval");
    a.fail.label = new Error("labels 500");
    const r1 = await sync([a]);
    expect(r1.errors.some((e) => e.message.includes("labels 500"))).toBe(true);
    a.fail.label = undefined;
    await sync([a]);
    expect(a.labelCalls).toEqual([{ ref: "o/r#1", label: "needs-human", on: true }]);
  });

  it("isolates adapter failures: a broken poll does not stop other adapters; one work order's read failure does not stop the next", async () => {
    const broken = fakeAdapter("github");
    broken.fail.poll = new Error("github is down");
    const ok = fakeAdapter("jira");
    ok.items = [item("PROJ-1"), item("PROJ-2")];
    const r = await sync([broken, ok]);
    expect(r.errors).toEqual([{ adapter: "github", message: expect.stringContaining("github is down") }]);
    expect(r.created).toHaveLength(2);

    const [w1, w2] = wos("jira");
    driveTo(w1!.id, "awaiting_spec_approval");
    driveTo(w2!.id, "awaiting_spec_approval");
    ok.fail.read = new Map([["PROJ-1", new Error("read PROJ-1 failed")]]);
    ok.push("PROJ-2", "amy", "approve");
    const r2 = await sync([ok]);
    expect(r2.errors).toHaveLength(1);
    expect(r2.errors[0]!.message).toContain("PROJ-1");
    expect(r2.transitions).toEqual([{ woId: w2!.id, event: "spec_approved" }]);
  });

  it("rate limiting stops that adapter's pass (one error, no hammering) but never throws", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1"), item("o/r#2")];
    await sync([a]);
    const [w1, w2] = wos();
    driveTo(w1!.id, "awaiting_spec_approval");
    driveTo(w2!.id, "awaiting_spec_approval");
    a.readCalls.length = 0;
    a.fail.read = new Map([
      ["o/r#1", new IntakeError("rate_limited", "github: rate limited", { retryAfterMs: 5000 })],
    ]);
    const r = await sync([a]);
    expect(r.errors).toHaveLength(1);
    expect(a.readCalls.filter((c) => c.ref === "o/r#2")).toEqual([]);
  });

  it("never throws, even if the store is closed underneath it", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    fx.store.close();
    const r = await sync([a]);
    expect(r.errors.length).toBeGreaterThan(0);
    // fixture cleanup closes again (tolerated)
  });

  it("only touches work orders of the given repoId", async () => {
    const a = fakeAdapter();
    a.items = [item("o/r#1")];
    await sync([a]);
    a.readCalls.length = 0;
    const other = await syncIntake(fx.deps, [a], { repoId: "someone-else" });
    expect(other.created).toEqual([]); // known ticket, not re-created under another repo
    expect(a.readCalls.filter((c) => c.ref === "o/r#1").length).toBe(0);
  });
});
