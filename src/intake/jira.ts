import { parseCommands } from "./commands.ts";
import { idAfter, makeRequester, requireEnv, type FetchLike, type Requester } from "./http.ts";
import { IntakeError, WORKPAD_MARKER, type ApprovalSignal, type IntakeAdapter, type IntakeItem } from "./types.ts";

export interface JiraAdapterOptions {
  /** e.g. `https://acme.atlassian.net` */
  baseUrl: string;
  projectKey: string;
  /** NAME of the env var holding the API token (never the token). Read at call time. */
  tokenEnv: string;
  /** NAME of the env var holding the account email. When given: Basic auth `email:token`; otherwise `Bearer <token>`. */
  emailEnv?: string;
  /** Default `project = KEY AND labels = factory AND statusCategory != Done`. */
  jql?: string;
  fetch?: FetchLike;
  env?: Record<string, string | undefined>;
}

const MAX_PAGES = 5;
const PAGE = 50;

/* ------------------------------------------------------------------ */
/* ADF (Atlassian Document Format) <-> text                            */
/* ------------------------------------------------------------------ */

interface AdfNode {
  type?: string;
  text?: string;
  content?: AdfNode[];
  attrs?: Record<string, unknown>;
}

const INLINE = new Set(["text", "hardBreak", "mention", "emoji", "inlineCard", "status", "date"]);

function indentRest(s: string, pad: string): string {
  return s
    .split("\n")
    .map((l, i) => (i === 0 ? l : l === "" ? l : pad + l))
    .join("\n");
}

/** Flatten an ADF document (or a plain string / null) to readable plain text. Never throws. */
export function adfToText(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node !== "object") return "";
  return render(node as AdfNode).trim();
}

function render(n: AdfNode): string {
  const kids = n.content ?? [];
  const attr = (k: string): string => (typeof n.attrs?.[k] === "string" ? (n.attrs[k] as string) : "");
  switch (n.type) {
    case "text":
      return n.text ?? "";
    case "hardBreak":
      return "\n";
    case "mention":
      return attr("text") || `@${attr("displayName") || attr("id") || "user"}`;
    case "emoji":
      return attr("text") || attr("shortName");
    case "inlineCard":
      return attr("url");
    case "status":
      return attr("text");
    case "date":
      return attr("timestamp");
    case "rule":
      return "---";
    case "codeBlock": {
      const code = kids.map((k) => k.text ?? "").join("");
      return `\`\`\`${attr("language")}\n${code}\n\`\`\``;
    }
    case "blockquote":
      return kids
        .map(render)
        .join("\n\n")
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
    case "bulletList":
    case "orderedList": {
      const ordered = n.type === "orderedList";
      const start = typeof n.attrs?.order === "number" ? (n.attrs.order as number) : 1;
      return kids
        .map((item, i) => {
          const marker = ordered ? `${start + i}. ` : "- ";
          return marker + indentRest(render(item), " ".repeat(marker.length));
        })
        .join("\n");
    }
    case "listItem":
      return kids.map(render).join("\n");
    case "tableRow":
      return kids.map((c) => render(c).replace(/\n+/g, " ")).join(" | ");
    case "table":
      return kids.map(render).join("\n");
    case "paragraph":
    case "heading":
      return kids.map(render).join("");
    default:
      if (kids.length === 0) return n.text ?? "";
      return kids.map(render).join(kids.every((k) => INLINE.has(k.type ?? "")) ? "" : "\n\n");
  }
}

/** Minimal markdown -> ADF: `#` headings, `- ` bullet runs, ``` fences, everything else paragraphs. */
export function markdownToAdf(md: string): unknown {
  const content: unknown[] = [];
  const text = (t: string): unknown[] => (t ? [{ type: "text", text: t }] : []);
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  let bullets: unknown[] | null = null;
  let code: string[] | null = null;
  const closeBullets = (): void => {
    if (bullets) content.push({ type: "bulletList", content: bullets });
    bullets = null;
  };
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      closeBullets();
      if (code) {
        content.push({ type: "codeBlock", content: text(code.join("\n")) });
        code = null;
      } else code = [];
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    const b = /^\s*[-*]\s+(.*)$/.exec(line);
    if (b) {
      bullets ??= [];
      bullets.push({ type: "listItem", content: [{ type: "paragraph", content: text(b[1]!) }] });
      continue;
    }
    closeBullets();
    if (line.trim() === "") continue;
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) content.push({ type: "heading", attrs: { level: Math.min(h[1]!.length, 6) }, content: text(h[2]!) });
    else content.push({ type: "paragraph", content: text(line) });
  }
  if (code) content.push({ type: "codeBlock", content: text((code as string[]).join("\n")) });
  closeBullets();
  return { type: "doc", version: 1, content };
}

/* ------------------------------------------------------------------ */
/* Adapter                                                             */
/* ------------------------------------------------------------------ */

interface JiraIssue {
  key: string;
  fields?: { summary?: string; description?: unknown; labels?: string[]; updated?: string };
}
interface JiraComment {
  id: string;
  body?: unknown;
  created?: string;
  author?: { accountId?: string; displayName?: string; accountType?: string };
}

export function createJiraAdapter(opts: JiraAdapterOptions): IntakeAdapter {
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl)) throw new IntakeError("config", `jira adapter: baseUrl must be http(s), got "${opts.baseUrl}"`);
  if (!/^[A-Z][A-Z0-9_]*$/i.test(opts.projectKey)) throw new IntakeError("config", `jira adapter: bad projectKey "${opts.projectKey}"`);
  const env = opts.env ?? process.env;
  const jql = opts.jql ?? `project = ${opts.projectKey} AND labels = factory AND statusCategory != Done`;
  const fetchImpl: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i));
  const http: Requester = makeRequester({
    service: "jira",
    fetchImpl,
    auth: () => {
      const token = requireEnv(env, opts.tokenEnv, "jira adapter");
      if (opts.emailEnv) {
        const email = requireEnv(env, opts.emailEnv, "jira adapter");
        const blob = Buffer.from(`${email}:${token}`).toString("base64");
        return { header: `Basic ${blob}`, secrets: [token, blob, email] };
      }
      return { header: `Bearer ${token}`, secrets: [token] };
    },
  });

  const key = (ref: string): string => {
    if (!/^[A-Z][A-Z0-9_]*-\d+$/i.test(ref)) throw new IntakeError("config", `jira adapter: bad issue key "${ref}"`);
    return ref;
  };
  const fields = "summary,description,labels,updated";
  const toItem = (i: JiraIssue): IntakeItem => ({
    ref: i.key,
    title: i.fields?.summary ?? i.key,
    body: adfToText(i.fields?.description),
    url: `${baseUrl}/browse/${i.key}`,
    labels: i.fields?.labels ?? [],
    ...(i.fields?.updated ? { updatedAt: i.fields.updated } : {}),
  });

  async function search(): Promise<JiraIssue[]> {
    const out: JiraIssue[] = [];
    // Current API: cursor pagination.
    let token: string | undefined;
    let supported = true;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = `${baseUrl}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields}&maxResults=${PAGE}${token ? `&nextPageToken=${encodeURIComponent(token)}` : ""}`;
      const r = await http.request("GET", url, { tolerate: page === 0 ? [404, 405, 410] : [] });
      if (page === 0 && [404, 405, 410].includes(r.status)) {
        supported = false;
        break;
      }
      const d = (r.data ?? {}) as { issues?: JiraIssue[]; nextPageToken?: string; isLast?: boolean };
      out.push(...(d.issues ?? []));
      if (d.isLast || !d.nextPageToken) break;
      token = d.nextPageToken;
    }
    if (supported) return out;
    // Legacy API: offset pagination (older Server/DC and pre-2025 Cloud).
    for (let page = 0, startAt = 0; page < MAX_PAGES; page++) {
      const r = await http.request("GET", `${baseUrl}/rest/api/3/search?jql=${encodeURIComponent(jql)}&fields=${fields}&maxResults=${PAGE}&startAt=${startAt}`);
      const d = (r.data ?? {}) as { issues?: JiraIssue[]; total?: number };
      const got = d.issues ?? [];
      out.push(...got);
      if (got.length === 0 || startAt + got.length >= (d.total ?? 0)) break;
      startAt += got.length;
    }
    return out;
  }

  async function listComments(k: string): Promise<JiraComment[]> {
    const all: JiraComment[] = [];
    for (let page = 0; page < MAX_PAGES * 2; page++) {
      const startAt = page * 100;
      const r = await http.request("GET", `${baseUrl}/rest/api/3/issue/${k}/comment?maxResults=100&startAt=${startAt}&orderBy=created`);
      const d = (r.data ?? {}) as { comments?: JiraComment[]; total?: number };
      const got = d.comments ?? [];
      all.push(...got);
      if (got.length === 0 || startAt + got.length >= (d.total ?? 0)) break;
    }
    return all;
  }

  return {
    name: "jira",

    async poll(): Promise<IntakeItem[]> {
      return (await search()).map(toItem);
    },

    async postWorkpad(ref, markdown): Promise<void> {
      const k = key(ref);
      const md = markdown.includes(WORKPAD_MARKER) ? markdown : `${WORKPAD_MARKER}\n${markdown}`;
      const body = markdownToAdf(md);
      const existing = (await listComments(k)).find((c) => adfToText(c.body).includes(WORKPAD_MARKER));
      if (existing) await http.request("PUT", `${baseUrl}/rest/api/3/issue/${k}/comment/${existing.id}`, { body: { body } });
      else await http.request("POST", `${baseUrl}/rest/api/3/issue/${k}/comment`, { body: { body } });
    },

    async readSignals(ref, sinceId): Promise<ApprovalSignal[]> {
      const k = key(ref);
      const out: ApprovalSignal[] = [];
      for (const c of await listComments(k)) {
        if (!idAfter(c.id, sinceId)) continue;
        if (c.author?.accountType === "app") continue; // bots / integrations
        const text = adfToText(c.body);
        if (text.includes(WORKPAD_MARKER)) continue;
        out.push(
          ...parseCommands(text, {
            by: c.author?.displayName ?? c.author?.accountId ?? "unknown",
            ...(c.author?.accountId ? { byId: c.author.accountId } : {}),
            at: c.created ?? "",
            id: c.id,
          }),
        );
      }
      return out;
    },

    async setLabel(ref, label, on): Promise<void> {
      const k = key(ref);
      await http.request("PUT", `${baseUrl}/rest/api/3/issue/${k}`, { body: { update: { labels: [on ? { add: label } : { remove: label }] } }, tolerate: on ? [] : [404] });
    },
  };
}
