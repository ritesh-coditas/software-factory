import fs from "node:fs";
import path from "node:path";
import { git, gitBuf, resolveSha } from "../eval/gitutil.ts";
import { EXCLUDED_DIRS, isExcludedPath, isTestFile } from "../onboard/map.ts";
import type { RepoConfig } from "../schemas/index.ts";
import { catalogFor, catalogSummary, packageRules } from "../uikit/catalog.ts";

/**
 * Deterministic context pack builder (no model, no network, read-only on the client repo).
 * Text is markdown-ish with three sections in priority order: Conventions, Repo map, Relevant files.
 */

export interface ContextPackOptions {
  repo: RepoConfig;
  /** Where to read files: a git ref in a repo/cache dir (no worktree needed; use git ls-tree/grep/show), or a plain directory (worktree). */
  source: { kind: "ref"; repoDir: string; ref: string } | { kind: "dir"; dir: string };
  /** Free text (intent/spec/task goal). Terms are extracted from it. */
  query: string;
  extraTerms?: string[];
  /** Paths to always include first (e.g. files a task whitelist names), if they exist. */
  pinnedFiles?: string[];
  maxChars?: number; // hard cap on text length, default 24000
  maxFiles?: number; // retrieved files cap, default 8
  /** One-line learnings from earlier work on this repo (see memory.ts `loadLearnings`); rendered after Conventions. Absent/empty -> no section. */
  learnings?: string[];
  /**
   * Retrieve source files only: prose (markdown/text, anything under docs/) is never RANKED in (pinned files still are).
   * Run wo_eb63: 10k of a worker's 25k-char pack were design docs that matched the intent's words, while the file to
   * change was cut off before the line to change. Use it for stages that read or write code.
   */
  codeOnly?: boolean;
}
export interface ContextPack {
  text: string;
  files: string[];
  truncated: boolean;
  sections: Array<{ name: string; chars: number }>;
}

const MARK = "[truncated]";
const MAX_FILE_BYTES = 200_000;
const MAX_QUERY_TERMS = 24;
const MAX_EXTRA_TERMS = 16;
const FILE_MAX_LINES = 160;
const FILE_MAX_CHARS = 4000;
const LINE_MAX_CHARS = 240;
const DOC_HEAD_LINES = 40;
const MAP_MAX_LINES = 120;
const SCAN_MAX_FILES = 4000;
const WALK_MAX_FILES = 20_000;
const CONVENTION_DOCS = ["README.md", "CONTRIBUTING.md", "CLAUDE.md", "AGENTS.md"];

const STOPWORDS = new Set(
  ("the and for are but not you all any can had her was one our out has have with this that from they will would there their what when which should must into than then them these those been being does doing did its also only each such via per use using used make makes get gets how why who where while about after before over under may might could just like more most some other new fix and or if so as at by in is it of on to be do we an a i").split(" "),
);

// ---------------------------------------------------------------- terms

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function usable(t: string): boolean {
  return t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t);
}

export function extractTerms(query: string, extra?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (t: string): void => {
    if (!seen.has(t) && usable(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  for (const raw of (query ?? "").match(/[\p{L}\p{N}_-]+/gu) ?? []) {
    const tok = raw.replace(/^[_-]+|[_-]+$/g, "");
    if (!tok) continue;
    push(tok.toLowerCase());
    const parts = tok
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[\s_-]+/)
      .map((p) => p.toLowerCase())
      .filter(Boolean);
    if (parts.length > 1) for (const p of parts) push(p);
  }
  const terms = out.slice(0, MAX_QUERY_TERMS);
  const have = new Set(terms);
  let added = 0;
  for (const e of extra ?? []) {
    const t = String(e ?? "").trim().toLowerCase();
    if (!t || have.has(t) || added >= MAX_EXTRA_TERMS) continue;
    have.add(t);
    terms.push(t);
    added++;
  }
  return terms;
}

// ---------------------------------------------------------------- security filters

const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".pdf", ".zip", ".gz", ".tgz", ".tar", ".bz2", ".xz", ".7z", ".rar", ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".exe", ".dll", ".so", ".dylib", ".class", ".jar", ".war", ".mp3", ".mp4", ".mov", ".avi", ".wav", ".wasm", ".bin", ".pyc", ".o", ".a", ".lib", ".sqlite", ".db", ".map",
]);
const SENSITIVE_EXT = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".tfstate", ".crt", ".cer", ".der", ".ppk", ".gpg", ".asc"]);
const SENSITIVE_NAMES = new Set(["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".npmrc", ".netrc", ".pypirc", ".htpasswd", ".git-credentials", "credentials", "credentials.json", "secrets.json", "secrets.yml", "secrets.yaml"]);
const LOCKFILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json", "cargo.lock", "poetry.lock", "pipfile.lock", "composer.lock", "gemfile.lock", "go.sum", "bun.lockb", "uv.lock", "pubspec.lock", "mix.lock"]);

function baseName(p: string): string {
  return p.slice(p.lastIndexOf("/") + 1);
}

function isSensitiveOrLock(p: string): boolean {
  const b = baseName(p).toLowerCase();
  if (b === ".env" || b.startsWith(".env.") || b.startsWith(".env-")) return true;
  if (SENSITIVE_NAMES.has(b) || LOCKFILES.has(b) || b.endsWith(".lock")) return true;
  const ext = path.posix.extname(b);
  return SENSITIVE_EXT.has(ext) || b.endsWith(".min.js") || b.endsWith(".min.css");
}

const SECRET_RES = [
  /(api[_-]?key|secret|token|password)\s*[:=]\s*['"][^'"]{8,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
];
const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

/** Replace secret-looking lines (and whole private-key blocks) with `[redacted]`. */
function redactLines(lines: string[]): string[] {
  const out: string[] = [];
  let inKey = false;
  for (const l of lines) {
    if (inKey) {
      out.push("[redacted]");
      if (KEY_END.test(l)) inKey = false;
      continue;
    }
    if (KEY_BEGIN.test(l)) {
      out.push("[redacted]");
      if (!KEY_END.test(l)) inKey = true;
      continue;
    }
    out.push(SECRET_RES.some((re) => re.test(l)) ? "[redacted]" : l);
  }
  return out;
}

function redactText(s: string): string {
  return redactLines(s.split("\n")).join("\n");
}

/** Repo-relative forward-slash path, or undefined if absolute / escaping / odd. */
function normalizeRel(p: unknown): string | undefined {
  if (typeof p !== "string" || p.includes("\0")) return undefined;
  const s = p.replace(/\\/g, "/").trim();
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s)) return undefined;
  const n = path.posix.normalize(s).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!n || n === "." || n.split("/").includes("..")) return undefined;
  return n;
}

// ---------------------------------------------------------------- sources

interface Entry {
  path: string;
  size: number;
}

interface Source {
  list(): Entry[];
  read(p: string): Buffer | undefined;
  /** term -> (path -> number of matching lines), case-insensitive fixed-string. */
  grep(terms: string[], cands: Map<string, Entry>): Map<string, Map<string, number>>;
}

function attempt<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function refSource(repoDir: string, ref: string): Source {
  let sha: string | undefined;
  const tree = (): string => {
    if (sha === undefined) sha = !ref || ref.startsWith("-") ? "" : (attempt(() => resolveSha(repoDir, ref)) ?? "");
    return sha;
  };
  return {
    list() {
      const t = tree();
      if (!t) return [];
      const out = attempt(() => git(repoDir, ["ls-tree", "-r", "-l", "-z", t]));
      if (!out) return [];
      const entries: Entry[] = [];
      for (const rec of out.split("\0")) {
        const tab = rec.indexOf("\t");
        if (tab < 0) continue;
        const [mode, type, , size] = rec.slice(0, tab).split(/\s+/);
        if (type !== "blob" || mode === "120000") continue;
        entries.push({ path: rec.slice(tab + 1), size: Number.parseInt(size ?? "0", 10) || 0 });
      }
      return entries;
    },
    read(p) {
      const t = tree();
      if (!t) return undefined;
      return attempt(() => gitBuf(repoDir, ["show", `${t}:${p}`]));
    },
    grep(terms, cands) {
      const res = new Map<string, Map<string, number>>();
      const t = tree();
      if (!t) return res;
      for (const term of terms) {
        const out = attempt(() => git(repoDir, ["grep", "-i", "-c", "-F", "-I", "-e", term, t, "--"]));
        if (!out) continue;
        const per = new Map<string, number>();
        for (const line of out.split("\n")) {
          if (!line.startsWith(`${t}:`)) continue;
          const rest = line.slice(t.length + 1);
          const i = rest.lastIndexOf(":");
          if (i < 0) continue;
          const p = rest.slice(0, i);
          const n = Number.parseInt(rest.slice(i + 1), 10);
          if (n > 0 && cands.has(p)) per.set(p, n);
        }
        if (per.size) res.set(term, per);
      }
      return res;
    },
  };
}

function dirSource(dir: string): Source {
  const root = path.resolve(dir);
  const safeRead = (p: string): Buffer | undefined => {
    const full = path.join(root, p);
    const rel = path.relative(root, full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    const st = fs.lstatSync(full);
    if (!st.isFile()) return undefined;
    return fs.readFileSync(full);
  };
  return {
    list() {
      const out: Entry[] = [];
      const walk = (rel: string): void => {
        if (out.length >= WALK_MAX_FILES) return;
        const ents = attempt(() => fs.readdirSync(path.join(root, rel), { withFileTypes: true })) ?? [];
        ents.sort((a, b) => cmp(a.name, b.name));
        for (const e of ents) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (!EXCLUDED_DIRS.has(e.name)) walk(r);
          } else if (e.isFile()) {
            const st = attempt(() => fs.lstatSync(path.join(root, r)));
            if (st) out.push({ path: r, size: st.size });
          }
          if (out.length >= WALK_MAX_FILES) return;
        }
      };
      walk("");
      return out;
    },
    read(p) {
      return attempt(() => safeRead(p));
    },
    grep(terms, cands) {
      const res = new Map<string, Map<string, number>>();
      let scanned = 0;
      for (const [p] of cands) {
        if (++scanned > SCAN_MAX_FILES) break;
        const buf = attempt(() => safeRead(p));
        if (!buf || buf.includes(0)) continue;
        const lower = buf.toString("utf8").toLowerCase();
        let lines: string[] | undefined;
        for (const term of terms) {
          if (!lower.includes(term)) continue;
          lines ??= lower.split("\n");
          let n = 0;
          for (const l of lines) if (l.includes(term)) n++;
          if (n > 0) {
            let per = res.get(term);
            if (!per) res.set(term, (per = new Map()));
            per.set(p, n);
          }
        }
      }
      return res;
    },
  };
}

function makeSource(s: ContextPackOptions["source"]): Source {
  return s.kind === "ref" ? refSource(s.repoDir, s.ref) : dirSource(s.dir);
}

// ---------------------------------------------------------------- reading

function readText(src: Source, e: Entry): string | undefined {
  if (e.size > MAX_FILE_BYTES) return undefined;
  const buf = src.read(e.path);
  if (!buf || buf.length > MAX_FILE_BYTES || buf.includes(0)) return undefined;
  return buf.toString("utf8").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

function isCandidate(e: Entry): boolean {
  return !isExcludedPath(e.path) && !isSensitiveOrLock(e.path) && !BINARY_EXT.has(path.posix.extname(e.path).toLowerCase()) && e.size <= MAX_FILE_BYTES;
}

function isMappable(e: Entry): boolean {
  return !isExcludedPath(e.path) && !isSensitiveOrLock(e.path);
}

// ---------------------------------------------------------------- sections

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)} ...` : s;
}

function buildConventions(repo: RepoConfig, src: Source | undefined, byPath: Map<string, Entry>): string {
  const L: string[] = ["## Conventions"];
  L.push(`- Repo: ${repo.name} (${repo.repoId}); stack: ${repo.stack}; default branch: ${repo.defaultBranch}`);
  const cmds: string[] = [];
  const c = repo.commands ?? {};
  for (const k of ["build", "typecheck", "lint", "test"] as const) {
    const cfg = c[k];
    if (cfg) cmds.push(`  - ${k}: \`${cfg.cmd}\`${cfg.baseline && cfg.baseline !== "not_run" ? ` (baseline on base: ${cfg.baseline})` : ""}`);
  }
  if (c.testTargeted) cmds.push(`  - testTargeted: \`${c.testTargeted}\``);
  L.push(cmds.length ? "- Commands:" : "- Commands: none detected");
  L.push(...cmds);
  const m = repo.map;
  if (m?.sourceRoots?.length) L.push(`- Source roots: ${m.sourceRoots.join(", ")}`);
  if (m?.testDirs?.length) L.push(`- Test dirs: ${m.testDirs.join(", ")}`);
  if (repo.warnings?.length) {
    L.push("- Warnings:");
    for (const w of repo.warnings) L.push(`  - ${clip(w, 300)}`);
  }
  const lines = redactLines(L);
  // An approved repository brief replaces the 40-line heads of README/CLAUDE.md: it was written from the whole docs
  // (PharmaFlow's CLAUDE.md keeps its file layout and test tiers after line 40, which the heads never showed).
  if (repo.brief?.trim()) {
    lines.push("", "### Repository brief (approved)", ...redactLines(repo.brief.trim().split("\n")).map((l) => clip(l, LINE_MAX_CHARS)));
    return lines.join("\n").replace(/\n+$/, "");
  }
  if (src) {
    for (const name of CONVENTION_DOCS) {
      const e = byPath.get(name);
      if (!e || !isCandidate(e)) continue;
      const text = readText(src, e);
      if (text === undefined) continue;
      const all = text.split("\n");
      const head = redactLines(all.slice(0, DOC_HEAD_LINES)).map((l) => clip(l, LINE_MAX_CHARS));
      while (head.length && head[head.length - 1]!.trim() === "") head.pop();
      lines.push("", `### ${name}${all.length > DOC_HEAD_LINES ? ` (first ${DOC_HEAD_LINES} lines)` : ""}`, ...head);
    }
  }
  return lines.join("\n").replace(/\n+$/, "");
}

/** UI kit rules + the component list of the installed package (only where the environment is readable: a worktree). */
function buildUiKit(repo: RepoConfig, source: ContextPackOptions["source"]): string | undefined {
  if (!repo.uiKit || repo.uiKit.enforce === "off") return undefined;
  const pkg = repo.uiKit.package;
  const lines = [`UI is built ONLY from "${pkg}" (sealed: no className/style/asChild/render; no other UI library; no native controls it replaces). Use the \`sunset\` tool to search components.`];
  if (source.kind === "dir") {
    const cat = catalogFor(source.dir, pkg);
    const rules = packageRules(cat, 3000);
    if (rules) lines.push(`The package's own rules (${cat.version}):`, rules);
    const summary = catalogSummary(cat, 2500);
    if (summary) lines.push(summary);
  }
  return lines.join("\n");
}

const LEARNINGS_MAX_LINES = 10;
const LEARNING_LINE_CHARS = 300;

function buildLearnings(learnings: string[] | undefined): string | undefined {
  const items = (Array.isArray(learnings) ? learnings : [])
    .map((l) => String(l ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, LEARNINGS_MAX_LINES);
  if (items.length === 0) return undefined;
  const lines = redactLines(items.map((l) => `- ${clip(l, LEARNING_LINE_CHARS)}`));
  return ["## Learnings from earlier work on this repo", ...lines].join("\n");
}

interface TreeNode {
  dirs: Map<string, TreeNode>;
  files: string[];
  total: number;
  matched: number;
}

function buildMap(paths: string[], terms: string[]): string {
  const newNode = (): TreeNode => ({ dirs: new Map(), files: [], total: 0, matched: 0 });
  const rootNode = newNode();
  const matchedPaths = new Set<string>();
  for (const p of paths) if (pathEvidence(p, terms) > 0) matchedPaths.add(p);
  for (const p of paths) {
    const segs = p.split("/");
    let n = rootNode;
    n.total++;
    if (matchedPaths.has(p)) n.matched++;
    for (const seg of segs.slice(0, -1)) {
      let child = n.dirs.get(seg);
      if (!child) n.dirs.set(seg, (child = newNode()));
      n = child;
      n.total++;
      if (matchedPaths.has(p)) n.matched++;
    }
    n.files.push(p);
  }
  const render = (node: TreeNode, indent: string, depth: number, maxDepth: number, out: string[]): void => {
    for (const name of [...node.dirs.keys()].sort(cmp)) {
      const child = node.dirs.get(name)!;
      if (depth + 1 > maxDepth && child.matched === 0) out.push(`${indent}${name}/ (${child.total} files)`);
      else {
        out.push(`${indent}${name}/`);
        render(child, `${indent}  `, depth + 1, maxDepth, out);
      }
    }
    const files = [...node.files].sort(cmp);
    const hit = files.filter((f) => matchedPaths.has(f));
    const rest = files.filter((f) => !matchedPaths.has(f));
    for (const f of hit) out.push(`${indent}${baseName(f)} *`);
    for (const f of rest) out.push(`${indent}${baseName(f)}`);
  };
  let lines: string[] = [];
  for (let maxDepth = 4; maxDepth >= 0; maxDepth--) {
    lines = [];
    render(rootNode, "", 0, maxDepth, lines);
    if (lines.length <= MAP_MAX_LINES) break;
  }
  if (lines.length > MAP_MAX_LINES) {
    const more = lines.length - (MAP_MAX_LINES - 1);
    lines = [...lines.slice(0, MAP_MAX_LINES - 1), `... (${more} more entries)`];
  }
  return ["## Repo map", `(${paths.length} files; \`*\` = path matches query terms)`, ...lines].join("\n");
}

// ---------------------------------------------------------------- ranking

/** Path evidence for ranking and map marking: substring hit = 12 per term; file-stem relation (slug ~ slugify) = 8. */
function pathEvidence(p: string, terms: string[]): number {
  const lower = p.toLowerCase();
  const stem = baseName(lower).replace(/\..*$/, "");
  let score = 0;
  for (const t of terms) {
    if (lower.includes(t)) score += 12;
    else if (stem.length >= 3 && t.length > stem.length && t.startsWith(stem)) score += 8;
  }
  return score;
}

function rank(cands: Entry[], terms: string[], hits: Map<string, Map<string, number>>): string[] {
  const scored: Array<{ p: string; s: number }> = [];
  for (const e of cands) {
    let s = pathEvidence(e.path, terms);
    for (const t of terms) {
      const n = hits.get(t)?.get(e.path) ?? 0;
      if (n > 0) s += 4 + 2 * Math.min(n, 5);
    }
    if (s <= 0) continue;
    if (isTestFile(e.path)) s -= 1;
    scored.push({ p: e.path, s });
  }
  scored.sort((a, b) => b.s - a.s || cmp(a.p, b.p));
  return scored.map((x) => x.p);
}

/** Prose, not code: docs, notes, plain text. */
export function isProse(p: string): boolean {
  return /\.(md|mdx|markdown|txt|rst|adoc)$/i.test(p) || /(^|\/)(docs?|documentation)\//i.test(p);
}

/**
 * Start line of the FILE_MAX_LINES window with the most query-term hits (lines matching more distinct terms weigh more).
 * The old window started at the FIRST hit, so a file whose relevant code sits low (DashboardLists.tsx:218, an import on
 * line 3 matching "dashboard") was shown without it.
 */
export function densestWindowStart(lines: readonly string[], terms: readonly string[], size: number): number {
  if (!terms.length || lines.length <= size) return 0;
  const w = lines.map((l) => {
    const low = l.toLowerCase();
    let n = 0;
    for (const t of terms) if (low.includes(t)) n++;
    return n * n;
  });
  let sum = 0;
  for (let i = 0; i < size; i++) sum += w[i]!;
  let best = sum;
  let bestStart = 0;
  for (let s = 1; s + size <= lines.length; s++) {
    sum += w[s + size - 1]! - w[s - 1]!;
    // ">=": among equally good windows take the latest, so the window STARTS at the hits instead of ending at them
    // (the char cap can cut the window short; hits at its top survive that).
    if (sum >= best) {
      best = sum;
      bestStart = s;
    }
  }
  if (best === 0) return 0;
  // Start a little above the first hit inside the chosen window.
  const firstInWindow = w.findIndex((x, i) => i >= bestStart && x > 0);
  return Math.max(0, firstInWindow - 10);
}

function renderFile(p: string, text: string, terms: string[]): string {
  const raw = text.split("\n");
  if (raw[raw.length - 1] === "") raw.pop();
  const lines = redactLines(raw);
  const total = lines.length;
  const lowerTerms = terms.filter(Boolean);
  const firstHit = lowerTerms.length ? lines.findIndex((l) => lowerTerms.some((t) => l.toLowerCase().includes(t))) : -1;
  const fits = total <= FILE_MAX_LINES && lines.reduce((a, l) => a + Math.min(l.length, LINE_MAX_CHARS) + 8, 0) <= FILE_MAX_CHARS;
  let start = 0;
  let end = total;
  if (!fits) {
    start = firstHit < 0 ? 0 : densestWindowStart(lines, lowerTerms, FILE_MAX_LINES);
    let chars = 0;
    end = start;
    while (end < total && end - start < FILE_MAX_LINES) {
      const add = Math.min(lines[end]!.length, LINE_MAX_CHARS) + 8;
      if (chars + add > FILE_MAX_CHARS && end > start) break;
      chars += add;
      end++;
    }
  }
  const width = String(end).length;
  const body = lines.slice(start, end).map((l, i) => `${String(start + i + 1).padStart(width)}: ${clip(l, LINE_MAX_CHARS)}`);
  let fence = "```";
  while (body.some((l) => l.includes(fence))) fence += "`";
  const note = fits ? "" : ` (lines ${start + 1}-${end} of ${total})`;
  const parts = [`### ${p}${note}`, fence];
  if (start > 0) parts.push(`... [${start} earlier lines omitted]`);
  parts.push(...body);
  if (end < total) parts.push(`... [${total - end} more lines omitted]`);
  parts.push(fence);
  return parts.join("\n");
}

function trimTo(text: string, cap: number): string {
  if (text.length <= cap) return text;
  if (cap <= MARK.length + 1) return text.slice(0, Math.max(0, cap));
  return `${text.slice(0, cap - MARK.length - 1).replace(/\s+$/, "")}\n${MARK}`;
}

// ---------------------------------------------------------------- main

export function buildContextPack(opts: ContextPackOptions): ContextPack {
  const maxChars = Math.max(0, Math.floor(Number.isFinite(opts.maxChars) ? (opts.maxChars as number) : 24_000));
  const maxFiles = Math.max(0, Math.floor(Number.isFinite(opts.maxFiles) ? (opts.maxFiles as number) : 8));
  const terms = attempt(() => extractTerms(opts.query ?? "", opts.extraTerms)) ?? [];
  const src = attempt(() => makeSource(opts.source));

  const byPath = new Map<string, Entry>();
  for (const e of (src && attempt(() => src.list())) || []) {
    const p = normalizeRel(e.path);
    if (p && p === e.path && !byPath.has(p)) byPath.set(p, e);
  }
  const all = [...byPath.values()].sort((a, b) => cmp(a.path, b.path));

  const parts: Array<{ name: string; text: string }> = [];
  let remaining = maxChars;
  let truncated = false;
  const included: string[] = [];

  const addSection = (name: string, text: string | undefined, cap: number): void => {
    if (!text) return;
    const sep = parts.length ? 2 : 0;
    const room = Math.min(remaining - sep, cap);
    if (text.length <= room) {
      parts.push({ name, text });
      remaining -= sep + text.length;
      return;
    }
    truncated = true;
    if (room < 40) return;
    const t = trimTo(text, room);
    parts.push({ name, text: t });
    remaining -= sep + t.length;
  };

  // (1) Conventions, (1b) Learnings, (2) Repo map
  addSection("Conventions", attempt(() => buildConventions(opts.repo, src, byPath)), Math.floor(maxChars * 0.35));
  addSection("Learnings", attempt(() => buildLearnings(opts.learnings)), Math.floor(maxChars * 0.15));
  addSection("UI kit", attempt(() => buildUiKit(opts.repo, opts.source)), Math.floor(maxChars * 0.15));
  const mapPaths = all.filter(isMappable).map((e) => e.path);
  addSection("Repo map", mapPaths.length ? attempt(() => buildMap(mapPaths, terms)) : undefined, Math.floor(maxChars * 0.25));

  // (3) Relevant files
  const relevant = attempt(() => {
    if (!src || all.length === 0) return undefined;
    const cands = new Map<string, Entry>();
    for (const e of all) if (isCandidate(e)) cands.set(e.path, e);
    const pinned: string[] = [];
    for (const raw of opts.pinnedFiles ?? []) {
      const p = normalizeRel(raw);
      if (p && cands.has(p) && !pinned.includes(p)) pinned.push(p);
    }
    const slots = Math.max(0, maxFiles - pinned.length);
    let ranked: string[] = [];
    if (slots > 0 && terms.length) {
      const hits = attempt(() => src.grep(terms, cands)) ?? new Map<string, Map<string, number>>();
      ranked = rank([...cands.values()].filter((e) => !pinned.includes(e.path) && !(opts.codeOnly && isProse(e.path))), terms, hits).slice(0, slots);
    }
    const blocks: Array<{ p: string; text: string }> = [];
    for (const p of [...pinned, ...ranked]) {
      const text = readText(src, cands.get(p)!);
      if (text !== undefined) blocks.push({ p, text: renderFile(p, text, terms) });
    }
    return blocks;
  });
  if (relevant && relevant.length) {
    const header = "## Relevant files";
    const sep = parts.length ? 2 : 0;
    const room = remaining - sep;
    let sec = header;
    const incl: string[] = [];
    for (const b of relevant) {
      const next = `${sec}\n\n${b.text}`;
      if (next.length <= room) {
        sec = next;
        incl.push(b.p);
        continue;
      }
      truncated = true;
      const left = room - sec.length - 2;
      if (left >= 200) {
        sec = `${sec}\n\n${trimTo(b.text, left)}`;
        incl.push(b.p);
      }
      break;
    }
    if (incl.length) {
      parts.push({ name: "Relevant files", text: sec });
      remaining -= sep + sec.length;
      included.push(...incl);
    }
  }

  let text = parts.map((p) => p.text).join("\n\n");
  if (truncated && !text.includes(MARK)) {
    const tail = text ? `\n${MARK}` : MARK;
    text = text.length + tail.length <= maxChars ? text + tail : (text.slice(0, Math.max(0, maxChars - tail.length)) + tail).slice(0, maxChars);
  }
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return { text, files: included, truncated, sections: parts.map((p) => ({ name: p.name, chars: p.text.length })) };
}
