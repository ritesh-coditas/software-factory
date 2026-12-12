/**
 * Component catalog of the installed UI kit, read from the package itself (never hand-written: a list rots, the shipped
 * files are the truth for the pinned version). Source order:
 *   0. `agents/components/*.md` (what @coditas-ai/sunset-ui ships for AI tools: description, examples, `#### Name` prop
 *      tables), merged with the exported names of its `.d.ts` entry; `agents/rules.md` is the package's own rule list;
 *   1. `components.json` shipped in the package root: { components: [{ name, props?, variants?, description? }] } (preferred;
 *      ask the Sunset team to publish it, the factory's TypeScript 7 has no compiler API to read types with);
 *   2. the package's `.d.ts` entry: exported PascalCase names, with `<Name>Props` members when they can be read.
 * The catalog holds names and prop names only, never the package's source.
 */
import fs from "node:fs";
import path from "node:path";
import { NATIVE_TO_SUNSET } from "./scan.ts";

export interface CatalogComponent {
  name: string;
  props: string[];
  /** Absolute path of the package's own doc for it (agents/components/<x>.md), when shipped. */
  doc?: string;
  variants?: Record<string, string[]>;
  description?: string;
}
export interface UiCatalog {
  package: string;
  version: string;
  source: "agents" | "manifest" | "types" | "none";
  /** Absolute path of the package's rules file (agents/rules.md), when shipped. */
  rulesFile?: string;
  components: CatalogComponent[];
}

const MAX_DTS_FILES = 400;
const DOC_EXCERPT_CHARS = 7000;

const readJson = (p: string): any => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
};

function typesEntry(pkgJson: any): string | undefined {
  const exp = pkgJson?.exports?.["."];
  const cand = [pkgJson?.types, pkgJson?.typings, typeof exp === "object" ? exp?.types ?? exp?.import?.types ?? exp?.default?.types : undefined];
  const hit = cand.find((c) => typeof c === "string");
  return hit;
}

/** Exported names (and the files they come from) of a .d.ts, following `export * from` / `export {..} from` re-exports. */
function collectExports(entry: string): Map<string, string> {
  const names = new Map<string, string>();
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length && seen.size < MAX_DTS_FILES) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const resolve = (spec: string): string | undefined => {
      if (!spec.startsWith(".")) return undefined;
      const base = path.resolve(path.dirname(file), spec);
      for (const c of [base, `${base}.d.ts`, `${base}.d.mts`, path.join(base, "index.d.ts"), base.replace(/\.m?js$/, ".d.ts"), base.replace(/\.m?js$/, ".d.mts")]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
      return undefined;
    };
    for (const m of text.matchAll(/export\s+\*\s+from\s+["']([^"']+)["']/g)) {
      const r = resolve(m[1]!);
      if (r) queue.push(r);
    }
    for (const m of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}(?:\s+from\s+["']([^"']+)["'])?/g)) {
      const target = m[2] ? resolve(m[2]) : undefined;
      for (const part of m[1]!.split(",")) {
        const t = part.trim().replace(/^type\s+/, "");
        if (!t) continue;
        const [orig, alias] = t.split(/\s+as\s+/);
        names.set((alias ?? orig)!.trim(), target ?? file);
      }
      if (target) queue.push(target);
    }
    for (const m of text.matchAll(/export\s+(?:declare\s+)?(?:const|function|class)\s+([A-Za-z_$][\w$]*)/g)) names.set(m[1]!, file);
  }
  return names;
}

function propsOf(name: string, dtsFiles: Iterable<string>): string[] {
  for (const f of new Set(dtsFiles)) {
    let text: string;
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    const re = new RegExp(`(?:interface\\s+${name}Props[^{]*|type\\s+${name}Props\\s*=[^{]*)\\{([^}]*)\\}`);
    const m = re.exec(text);
    if (m) return [...m[1]!.matchAll(/^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*:/gm)].map((x) => x[1]!);
  }
  return [];
}

/** Parse one `agents/components/<x>.md`: the names its import line brings, their prop tables, the one-line description. */
export function parseAgentDoc(text: string, pkg: string, docPath: string): CatalogComponent[] {
  const body = text.replace(/^---[\s\S]*?---\s*/, "");
  const imp = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*["']${pkg.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}["']`).exec(body);
  if (!imp) return [];
  const names = imp[1]!.split(",").map((n) => n.trim()).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n) && !/Props$/.test(n) && !/^use[A-Z]/.test(n));
  const title = /^#\s+.+\n+((?:(?!>|#|```).+\n?)+)/m.exec(body)?.[1]?.trim().replace(/\s+/g, " ");
  const propsBy = new Map<string, string[]>();
  for (const sec of body.split(/^####\s+/m).slice(1)) {
    const head = sec.split("\n", 1)[0]!.trim();
    const props = [...sec.matchAll(/^\|\s*`([A-Za-z_$][\w$]*)\??`\s*\|/gm)].map((m) => m[1]!);
    if (head && props.length) propsBy.set(head.replace(/[^\w$].*$/, ""), props);
  }
  return names.map((name, i) => ({ name, props: propsBy.get(name) ?? [], doc: docPath, ...(i === 0 && title ? { description: title.slice(0, 200) } : {}) }));
}

/** The catalog of `pkg` as installed under `<root>/node_modules`. `source: "none"` when it is not installed. */
export function buildCatalog(root: string, pkg: string): UiCatalog {
  const dir = path.join(root, "node_modules", ...pkg.split("/"));
  const pj = readJson(path.join(dir, "package.json"));
  if (!pj) return { package: pkg, version: "", source: "none", components: [] };
  const version = String(pj.version ?? "");
  const manifest = readJson(path.join(dir, "components.json"));
  if (manifest && Array.isArray(manifest.components)) {
    const components: CatalogComponent[] = manifest.components
      .filter((c: any) => typeof c?.name === "string")
      .map((c: any) => ({ name: c.name, props: Array.isArray(c.props) ? c.props.map(String) : [], ...(c.variants && typeof c.variants === "object" ? { variants: c.variants } : {}), ...(typeof c.description === "string" ? { description: c.description } : {}) }));
    return { package: pkg, version, source: "manifest", components };
  }
  const rel = typesEntry(pj);
  const entry = rel ? path.resolve(dir, rel) : undefined;
  const agentsDir = path.join(dir, "agents", "components");
  if (fs.existsSync(agentsDir)) {
    const byName = new Map<string, CatalogComponent>();
    for (const f of fs.readdirSync(agentsDir).filter((x) => x.endsWith(".md")).sort()) {
      const docPath = path.join(agentsDir, f);
      try {
        for (const c of parseAgentDoc(fs.readFileSync(docPath, "utf8"), pkg, docPath)) if (!byName.has(c.name)) byName.set(c.name, c);
      } catch {
        /* a broken doc must not hide the rest */
      }
    }
    if (entry && fs.existsSync(entry)) for (const [n] of collectExports(entry)) if (/^[A-Z]/.test(n) && !/Props$|Context$|Variants$/.test(n) && !byName.has(n)) byName.set(n, { name: n, props: [] });
    if (byName.size > 0) {
      const rules = path.join(dir, "agents", "rules.md");
      return { package: pkg, version, source: "agents", ...(fs.existsSync(rules) ? { rulesFile: rules } : {}), components: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)) };
    }
  }
  if (!entry || !fs.existsSync(entry)) return { package: pkg, version, source: "none", components: [] };
  const exports = collectExports(entry);
  const components = [...exports.entries()]
    .filter(([n]) => /^[A-Z]/.test(n) && !/Props$|Context$|Variants$/.test(n))
    .map(([name, file]) => ({ name, props: propsOf(name, [file, entry]) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { package: pkg, version, source: "types", components };
}

const cache = new Map<string, UiCatalog>();
/** Cached per (root, package): the golden environment never changes under a work order. */
export function catalogFor(root: string, pkg: string): UiCatalog {
  const key = `${root}\0${pkg}`;
  let c = cache.get(key);
  if (!c || c.source === "none") cache.set(key, (c = buildCatalog(root, pkg)));
  return c;
}

export const componentNames = (c: UiCatalog): string[] => c.components.map((x) => x.name);

/** Group `Dialog`, `DialogContent`, `DialogHeader`... under their root name for compact display. */
function groups(c: UiCatalog): Array<{ root: string; members: CatalogComponent[] }> {
  const names = new Set(c.components.map((x) => x.name));
  const roots = new Map<string, CatalogComponent[]>();
  for (const comp of c.components) {
    let root = comp.name;
    for (const other of names) if (other !== comp.name && comp.name.startsWith(other) && other.length < root.length && other.length >= 3) root = other;
    (roots.get(root) ?? roots.set(root, []).get(root)!).push(comp);
  }
  return [...roots.entries()].map(([root, members]) => ({ root, members })).sort((a, b) => a.root.localeCompare(b.root));
}

/** Size-capped summary for the context pack / the `sunset list` tool. */
export function catalogSummary(c: UiCatalog, maxChars = 3500): string {
  if (c.components.length === 0) return "";
  const lines = [`Components of ${c.package}@${c.version} (import from "${c.package}"):`];
  for (const g of groups(c)) {
    const subs = g.members.filter((m) => m.name !== g.root).map((m) => m.name.slice(g.root.length));
    lines.push(`- ${g.root}${subs.length ? ` (+ ${subs.join(", ")})` : ""}`);
  }
  let text = lines.join("\n");
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n[truncated: use the sunset tool: search <need>]`;
  return text;
}

const SYNONYMS: Record<string, string[]> = {
  modal: ["Dialog", "Sheet", "Drawer", "AlertDialog"],
  popup: ["Popover", "Dialog", "HoverCard"],
  dropdown: ["DropdownMenu", "Select", "Combobox"],
  menu: ["DropdownMenu", "ContextMenu", "Menubar", "NavigationMenu"],
  toast: ["Toaster", "toast"],
  notification: ["Toaster", "toast", "Alert"],
  tooltip: ["Tooltip"],
  tab: ["Tabs"],
  chart: ["ChartContainer", "Chart"],
  graph: ["ChartContainer"],
  form: ["Field", "Input", "Label", "Form"],
  text: ["Input", "Textarea"],
  checkbox: ["Checkbox"],
  toggle: ["Switch", "Toggle"],
  date: ["Calendar", "DatePicker"],
  list: ["Table", "Command"],
  grid: ["Table"],
  loading: ["Skeleton", "Spinner", "Progress"],
  sidebar: ["Sidebar", "SidebarProvider"],
};

export interface CatalogHit {
  name: string;
  props: string[];
  why: string;
}

/** Components matching a free-text need: by name substring, synonym and native-element hint. Deterministic. */
export function searchCatalog(c: UiCatalog, need: string): CatalogHit[] {
  const terms = need.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const hits = new Map<string, CatalogHit>();
  const consider = (comp: CatalogComponent, why: string): void => {
    if (!hits.has(comp.name)) hits.set(comp.name, { name: comp.name, props: comp.props, why });
  };
  for (const comp of c.components) {
    const lower = comp.name.toLowerCase();
    for (const t of terms) {
      if (t.length >= 3 && lower.includes(t)) consider(comp, `name matches "${t}"`);
      else if (comp.description && t.length >= 4 && comp.description.toLowerCase().includes(t)) consider(comp, `description mentions "${t}"`);
    }
    for (const t of terms) {
      const syn = SYNONYMS[t];
      if (syn?.includes(comp.name)) consider(comp, `usual choice for "${t}"`);
      const native = NATIVE_TO_SUNSET[t];
      if (native && native === comp.name) consider(comp, `replaces native <${t}>`);
    }
  }
  return [...hits.values()].slice(0, 15);
}

export function describeComponent(c: UiCatalog, name: string): string | undefined {
  const comp = c.components.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!comp) return undefined;
  const parts = c.components.filter((x) => x.name !== comp.name && x.name.startsWith(comp.name)).map((x) => x.name);
  let docText = "";
  if (comp.doc) {
    try {
      docText = fs.readFileSync(comp.doc, "utf8").replace(/^---[\s\S]*?---\s*/, "").replace(/^>.*Generated, do not edit.*\n/m, "");
      if (docText.length > DOC_EXCERPT_CHARS) docText = `${docText.slice(0, DOC_EXCERPT_CHARS)}\n[... doc truncated: read ${comp.doc} for the rest]`;
    } catch {
      /* fall back to the summary below */
    }
  }
  if (docText) return `${comp.name} (from the package's own docs):\n${docText}`;
  return [
    `${comp.name}: import { ${comp.name} } from "${c.package}"`,
    comp.description ? comp.description : "",
    comp.props.length ? `props: ${comp.props.join(", ")}` : "props: (not listed; read the package's types in node_modules if needed)",
    ...(comp.variants ? Object.entries(comp.variants).map(([k, v]) => `${k}: ${v.join(" | ")}`) : []),
    parts.length ? `related parts: ${parts.join(", ")}` : "",
    "No className/style/asChild/render. Layout: wrap in your own element.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The package's own rule bullets (`## The rules` of agents/rules.md), size-capped, for the context pack. Empty when not shipped. */
export function packageRules(c: UiCatalog, maxChars = 3500): string {
  if (!c.rulesFile) return "";
  try {
    const t = fs.readFileSync(c.rulesFile, "utf8");
    const sec = /^##\s+The rules\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m.exec(t)?.[1] ?? "";
    const bullets = sec.split("\n").filter((l) => l.startsWith("- "));
    let out = "";
    for (const b of bullets) {
      if (out.length + b.length + 1 > maxChars) break;
      out += `${b}\n`;
    }
    return out.trim();
  } catch {
    return "";
  }
}
