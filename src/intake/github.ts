import { parseCommands } from "./commands.ts";
import { hasNextPage, idAfter, makeRequester, requireEnv, type FetchLike, type Requester } from "./http.ts";
import { IntakeError, WORKPAD_MARKER, type ApprovalSignal, type IntakeAdapter, type IntakeItem } from "./types.ts";

export interface GithubAdapterOptions {
  /** `owner/name` */
  repo: string;
  /** NAME of the env var holding the token (never the token itself). Read at call time. */
  tokenEnv: string;
  fetch?: FetchLike;
  /** Default `https://api.github.com` (GitHub Enterprise: `https://host/api/v3`). */
  apiBase?: string;
  /** Issues carrying this label are intake candidates. Default `factory`. */
  intakeLabel?: string;
  env?: Record<string, string | undefined>;
}

const MAX_ISSUE_PAGES = 5;
const MAX_COMMENT_PAGES = 10;

interface GhLabel {
  name?: string;
}
interface GhUser {
  login?: string;
  type?: string;
}
interface GhIssue {
  number: number;
  title?: string;
  body?: string | null;
  html_url?: string;
  labels?: Array<string | GhLabel>;
  updated_at?: string;
  pull_request?: unknown;
}
interface GhComment {
  id: number;
  body?: string | null;
  user?: GhUser | null;
  created_at?: string;
}

export function createGithubAdapter(opts: GithubAdapterOptions): IntakeAdapter {
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) throw new IntakeError("config", `github adapter: repo must look like "owner/name", got "${opts.repo}"`);
  const env = opts.env ?? process.env;
  const base = (opts.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
  const label = opts.intakeLabel ?? "factory";
  const fetchImpl: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  const http: Requester = makeRequester({
    service: "github",
    fetchImpl,
    extraHeaders: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    auth: () => {
      const token = requireEnv(env, opts.tokenEnv, "github adapter");
      return { header: `Bearer ${token}`, secrets: [token] };
    },
  });

  const issueNumber = (ref: string): number => {
    const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
    if (!m) throw new IntakeError("config", `github adapter: bad issue ref "${ref}" (expected owner/name#123)`);
    if (m[1]!.toLowerCase() !== opts.repo.toLowerCase()) throw new IntakeError("config", `github adapter: ref "${ref}" belongs to a different repo than ${opts.repo}`);
    return Number(m[2]);
  };

  async function listComments(n: number): Promise<GhComment[]> {
    const all: GhComment[] = [];
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const r = await http.request("GET", `${base}/repos/${opts.repo}/issues/${n}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(r.data)) throw new IntakeError("bad_response", "github GET comments: expected an array");
      all.push(...(r.data as GhComment[]));
      if (!hasNextPage(r.headers)) break;
    }
    return all;
  }

  return {
    name: "github",

    async poll(): Promise<IntakeItem[]> {
      const items: IntakeItem[] = [];
      for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
        const r = await http.request("GET", `${base}/repos/${opts.repo}/issues?labels=${encodeURIComponent(label)}&state=open&per_page=50&page=${page}`);
        if (!Array.isArray(r.data)) throw new IntakeError("bad_response", "github GET issues: expected an array");
        for (const i of r.data as GhIssue[]) {
          if (i.pull_request) continue; // the issues API also returns PRs
          items.push({
            ref: `${opts.repo}#${i.number}`,
            title: i.title ?? `(untitled #${i.number})`,
            body: i.body ?? "",
            ...(i.html_url ? { url: i.html_url } : {}),
            labels: (i.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
            ...(i.updated_at ? { updatedAt: i.updated_at } : {}),
          });
        }
        if (!hasNextPage(r.headers)) break;
      }
      return items;
    },

    async postWorkpad(ref, markdown): Promise<void> {
      const n = issueNumber(ref);
      const body = markdown.includes(WORKPAD_MARKER) ? markdown : `${WORKPAD_MARKER}\n${markdown}`;
      const existing = (await listComments(n)).find((c) => (c.body ?? "").includes(WORKPAD_MARKER));
      if (existing) await http.request("PATCH", `${base}/repos/${opts.repo}/issues/comments/${existing.id}`, { body: { body } });
      else await http.request("POST", `${base}/repos/${opts.repo}/issues/${n}/comments`, { body: { body } });
    },

    async readSignals(ref, sinceId): Promise<ApprovalSignal[]> {
      const n = issueNumber(ref);
      const out: ApprovalSignal[] = [];
      for (const c of await listComments(n)) {
        const id = String(c.id);
        if (!idAfter(id, sinceId)) continue;
        const text = c.body ?? "";
        if (text.includes(WORKPAD_MARKER)) continue;
        const login = c.user?.login ?? "unknown";
        if (c.user?.type === "Bot" || login.endsWith("[bot]")) continue;
        out.push(...parseCommands(text, { by: login, at: c.created_at ?? "", id }));
      }
      return out;
    },

    async setLabel(ref, name, on): Promise<void> {
      const n = issueNumber(ref);
      if (on) await http.request("POST", `${base}/repos/${opts.repo}/issues/${n}/labels`, { body: { labels: [name] } });
      else await http.request("DELETE", `${base}/repos/${opts.repo}/issues/${n}/labels/${encodeURIComponent(name)}`, { tolerate: [404] });
    },
  };
}
