import { IntakeError } from "./types.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Replace every secret (and any `Bearer x` / `Basic x` / `token x` header echo) with a placeholder. */
export function scrubText(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join("[REDACTED]");
  }
  return out.replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]");
}

export function truncate(s: string, max = 300): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}...`;
}

export interface Auth {
  /** Full `Authorization` header value. */
  header: string;
  /** Raw secret strings to scrub from any message (token, basic-auth blob, ...). */
  secrets: string[];
}

export interface Requester {
  /** Returns parsed JSON (or null for an empty body) plus response headers. Throws IntakeError for non-2xx (unless status is in `tolerate`). */
  request(method: string, url: string, opts?: { body?: unknown; tolerate?: number[] }): Promise<{ status: number; data: unknown; headers: Headers }>;
}

export function makeRequester(cfg: { service: string; fetchImpl: FetchLike; auth: () => Auth; extraHeaders?: Record<string, string>; timeoutMs?: number; now?: () => number }): Requester {
  const now = cfg.now ?? Date.now;
  return {
    async request(method, url, opts = {}) {
      const auth = cfg.auth(); // throws IntakeError('config') naming the env var only
      const headers: Record<string, string> = {
        Authorization: auth.header,
        Accept: "application/json",
        "User-Agent": "software-factory-intake",
        ...cfg.extraHeaders,
      };
      const init: RequestInit = { method, headers, signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000) };
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(opts.body);
      }
      const where = `${cfg.service} ${method} ${new URL(url).pathname}`;
      let res: Response;
      try {
        res = await cfg.fetchImpl(url, init);
      } catch (e) {
        throw new IntakeError("network", scrubText(`${where} failed: ${e instanceof Error ? e.message : String(e)}`, auth.secrets));
      }
      const text = await res.text().catch(() => "");
      if (!res.ok && !(opts.tolerate ?? []).includes(res.status)) {
        const rate = rateLimit(res, text, now());
        if (rate !== undefined) throw new IntakeError("rate_limited", scrubText(`${where}: rate limited (HTTP ${res.status}), retry after ${Math.ceil(rate / 1000)}s`, auth.secrets), { retryAfterMs: rate, status: res.status });
        throw new IntakeError("http", scrubText(`${where}: HTTP ${res.status} ${truncate(text)}`, auth.secrets), { status: res.status });
      }
      let data: unknown = null;
      if (text.trim()) {
        try {
          data = JSON.parse(text);
        } catch {
          if (res.ok) throw new IntakeError("bad_response", scrubText(`${where}: response is not JSON: ${truncate(text, 120)}`, auth.secrets), { status: res.status });
        }
      }
      return { status: res.status, data, headers: res.headers };
    },
  };
}

/** ms to wait when the response is a rate limit (429, or 403 with exhausted quota / Retry-After / "rate limit" body), else undefined. */
function rateLimit(res: Response, body: string, nowMs: number): number | undefined {
  const retry = res.headers.get("retry-after");
  const reset = res.headers.get("x-ratelimit-reset");
  const remaining = res.headers.get("x-ratelimit-remaining");
  const limited = res.status === 429 || (res.status === 403 && (remaining === "0" || retry !== null || /rate limit/i.test(body)));
  if (!limited) return undefined;
  if (retry !== null && Number.isFinite(Number(retry))) return Math.max(0, Number(retry) * 1000);
  if (reset !== null && Number.isFinite(Number(reset))) return Math.max(0, Number(reset) * 1000 - nowMs);
  return 60_000;
}

/** True when the Link header advertises a next page. */
export function hasNextPage(headers: Headers): boolean {
  const link = headers.get("link");
  return !!link && /<[^>]*>\s*;\s*rel="?next"?/i.test(link);
}

/** Compare comment ids: numerically when both are integers, else lexicographically. */
export function idAfter(id: string, sinceId: string | undefined): boolean {
  if (sinceId === undefined || sinceId === "") return true;
  if (/^\d+$/.test(id) && /^\d+$/.test(sinceId)) return BigInt(id) > BigInt(sinceId);
  return id > sinceId;
}

/** Read an env var at call time; the error names the VARIABLE only. */
export function requireEnv(env: Record<string, string | undefined>, name: string, what: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === "") throw new IntakeError("config", `${what}: environment variable ${name} is not set`);
  return v.trim();
}
