/**
 * UI-kit compliance scanner (pure, no model, no git, no TypeScript compiler API: the factory's TypeScript 7 ships none,
 * so this is a small tokenizer like outline.ts). Input is the FULL content of each changed file plus the set of line
 * numbers the candidate ADDED, so pre-existing code is never blamed, while JSX on an added line can still be resolved
 * against an import that was already there.
 *
 * Known blind spots (the typecheck gate and the reviewer are the backstops): components chosen at runtime
 * (`const C = cond ? A : B; <C className>`), props spread from an object (`<Button {...p}>`), JSX inside template strings.
 */
import path from "node:path";

export type UiRule = "foreign-ui-import" | "raw-toast" | "sunset-internal-import" | "sealed-prop" | "native-control" | "handrolled-primitive" | "css-restyle";

export interface UiViolation {
  rule: UiRule;
  file: string;
  line: number;
  message: string;
}

export interface UiScanFile {
  /** Repo-relative POSIX path. */
  path: string;
  content: string;
  /** 1-based line numbers added by the candidate. */
  added: ReadonlySet<number>;
  /** The file did not exist on the base. */
  isNew: boolean;
}

export interface UiScanOptions {
  /** Sunset package name, e.g. "@coditas-ai/sunset-ui". */
  pkg: string;
  /** Component names the package exports (empty = unknown: native-control then uses the built-in mapping, handrolled-primitive checks only the shadcn path). */
  components?: readonly string[];
}

/** Module prefixes of other UI kits / toast libraries. `sonner` is Sunset's own dependency: use `toast` from the package. */
export const FOREIGN_UI_MODULES: readonly string[] = [
  "@radix-ui/", "@mui/", "@material-ui/", "antd", "@ant-design/", "@chakra-ui/", "@headlessui/", "react-bootstrap", "@mantine/", "@nextui-org/", "@heroui/",
  "primereact", "semantic-ui-react", "@blueprintjs/", "@fluentui/", "react-aria-components", "@ariakit/", "react-select", "@base-ui", "@base-ui-components/",
];
const TOAST_MODULES = ["sonner", "react-hot-toast", "react-toastify"];

/** Native element -> the Sunset component that replaces it. */
export const NATIVE_TO_SUNSET: Readonly<Record<string, string>> = {
  button: "Button",
  input: "Input",
  select: "Select",
  textarea: "Textarea",
  dialog: "Dialog",
  table: "Table",
  progress: "Progress",
  hr: "Separator",
};
/** Input types with no Sunset equivalent concern. */
const INPUT_TYPES_ALLOWED = new Set(["hidden", "file"]);

/** Props Sunset drops at runtime. Components whose types admit some of them for structural reasons are exempt. */
const SEALED_PROP = /^(?:className|style|asChild|render|classNames|wrapperStyle|[a-zA-Z]*ClassName)$/;
const SEALED_EXEMPT_TAGS = new Set(["HoverCardTrigger", "ContextMenuTrigger", "InputGroupButton"]);
/** Public subpaths of the package ("exports"): CSS, tokens, eslint, a2ui, and one-segment component entries (`pkg/button`). Anything deeper reaches into internals. */
const isPublicSubpath = (sub: string): boolean => /^(?:styles\.css|base\.css|tokens\.(?:css|json|md)|eslint|a2ui|a2ui\/catalog\.json|[a-z][a-z0-9-]*)$/.test(sub) && !/^(?:src|dist|lib|components|hooks|node_modules|registry|agents|themes)$/.test(sub);
const SRC_EXT = /\.(?:[mc]?[jt]sx?)$/;
const CSS_EXT = /\.(?:css|scss|sass|less)$/;
const TEST_FILE = /(?:\.|\/)(?:test|spec)\.[mc]?[jt]sx?$|(?:^|\/)__tests__\//;

/** Replace comments with spaces (newlines kept) so line numbers stay valid. Strings are left alone. */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let q: string | null = null;
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (q) {
      out += c;
      if (c === "\\") {
        out += src[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === q) q = null;
      i++;
    } else if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") (out += " "), i++;
    } else if (c === "/" && n === "*") {
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) (out += src[i] === "\n" ? "\n" : " "), i++;
      out += "  ";
      i += 2;
    } else {
      if (c === '"' || c === "'" || c === "`") q = c;
      out += c;
      i++;
    }
  }
  return out;
}

const lineAt = (src: string, idx: number): number => {
  let n = 1;
  for (let i = 0; i < idx; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
};

interface ImportRec {
  module: string;
  line: number;
  /** local name -> imported name ("*" = namespace, "default" = default import) */
  locals: Map<string, string>;
}

function parseImports(code: string): ImportRec[] {
  const out: ImportRec[] = [];
  const re = /\bimport\s+(?:type\s+)?([\w$*{][^;'"`]*?)\s*from\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\brequire\(\s*["']([^"']+)["']\s*\)|\bimport\(\s*["']([^"']+)["']\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    const module = m[2] ?? m[3] ?? m[4] ?? m[5]!;
    const locals = new Map<string, string>();
    const clause = m[1];
    if (clause) {
      const ns = /\*\s+as\s+([\w$]+)/.exec(clause);
      if (ns) locals.set(ns[1]!, "*");
      const braces = /\{([^}]*)\}/.exec(clause);
      if (braces) {
        for (const part of braces[1]!.split(",")) {
          const t = part.trim().replace(/^type\s+/, "");
          if (!t) continue;
          const [imp, loc] = t.split(/\s+as\s+/);
          locals.set((loc ?? imp)!.trim(), imp!.trim());
        }
      }
      const def = /^([\w$]+)\s*(?:,|$)/.exec(clause.trim());
      if (def && !clause.trim().startsWith("{") && !clause.trim().startsWith("*")) locals.set(def[1]!, "default");
    }
    out.push({ module, line: lineAt(code, m.index + m[0].lastIndexOf(module)), locals });
  }
  return out;
}

interface JsxTag {
  name: string;
  line: number;
  attrs: Array<{ name: string; line: number; value?: string }>;
}

/** Opening JSX tags (and their attributes) of a .tsx/.jsx source. Attribute values are skipped with brace/quote nesting. */
export function parseJsxTags(code: string): JsxTag[] {
  const tags: JsxTag[] = [];
  const open = /<([A-Za-z][\w.]*)(?=[\s/>])/g;
  let m: RegExpExecArray | null;
  while ((m = open.exec(code))) {
    const prev = code[m.index - 1] ?? "";
    // `a < b`, generics `<T,>`, `x<y` comparisons: JSX tags follow `(`, `{`, `>`, `}`, `)`, `,`, `?`, `:`, `&`, `|`, `=`, `;`, `return`, or a line start.
    if (/[\w$)\]]/.test(prev)) continue;
    const before = code.slice(Math.max(0, m.index - 12), m.index);
    if (/\b(?:extends|as|keyof|typeof|new)\s*$/.test(before)) continue;
    const startLine = lineAt(code, m.index);
    let i = m.index + m[0].length;
    const attrs: JsxTag["attrs"] = [];
    let ok = false;
    while (i < code.length) {
      while (i < code.length && /\s/.test(code[i]!)) i++;
      const c = code[i];
      if (c === "/" && code[i + 1] === ">") {
        ok = true;
        break;
      }
      if (c === ">") {
        ok = true;
        break;
      }
      if (c === "{") {
        i = skipBraces(code, i);
        continue;
      }
      const a = /^[\w:.-]+/.exec(code.slice(i, i + 80));
      if (!a) break;
      const aLine = lineAt(code, i);
      i += a[0].length;
      while (i < code.length && /\s/.test(code[i]!)) i++;
      let value: string | undefined;
      if (code[i] === "=") {
        i++;
        while (i < code.length && /\s/.test(code[i]!)) i++;
        const v = code[i];
        if (v === '"' || v === "'") {
          const end = code.indexOf(v, i + 1);
          if (end < 0) break;
          value = code.slice(i + 1, end);
          i = end + 1;
        } else if (v === "{") {
          const end = skipBraces(code, i);
          value = code.slice(i + 1, end - 1);
          i = end;
        }
      }
      attrs.push({ name: a[0], line: aLine, ...(value !== undefined ? { value } : {}) });
    }
    if (ok) tags.push({ name: m[1]!, line: startLine, attrs });
  }
  return tags;
}

/** Index just after the `}` matching the `{` at `i` (strings and template literals respected). */
function skipBraces(code: string, i: number): number {
  let depth = 0;
  let q: string | null = null;
  for (; i < code.length; i++) {
    const c = code[i]!;
    if (q) {
      if (c === "\\") i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return code.length;
}

const isForeign = (mod: string): boolean => FOREIGN_UI_MODULES.some((p) => (p.endsWith("/") || p.startsWith("@base-ui") ? mod.startsWith(p) : mod === p || mod.startsWith(`${p}/`)));

export function scanUiKit(files: readonly UiScanFile[], opts: UiScanOptions): UiViolation[] {
  const out: UiViolation[] = [];
  const known = new Set(opts.components ?? []);
  for (const f of files) {
    const isSrc = SRC_EXT.test(f.path);
    const isCss = CSS_EXT.test(f.path);
    if (!isSrc && !isCss) continue;
    const add = (rule: UiRule, line: number, message: string): void => {
      if (f.added.has(line)) out.push({ rule, file: f.path, line, message });
    };
    const code = stripComments(f.content);

    if (isCss || isSrc) {
      const lines = code.split("\n");
      lines.forEach((l, i) => {
        if (!f.added.has(i + 1) || TEST_FILE.test(f.path)) return;
        if (/\[data-slot|(?:^|[\s,{>+~(.])\.sn-[\w-]/.test(l)) add("css-restyle", i + 1, "targets Sunset internals ([data-slot] / .sn-* classes): unsupported and may break on any release. Ask for a variant or a prop instead, or wrap the component in your own element.");
      });
    }
    if (!isSrc) continue;

    const imports = parseImports(code);
    const sunsetLocals = new Map<string, string>();
    for (const imp of imports) {
      const sub = imp.module === opts.pkg ? "" : imp.module.startsWith(`${opts.pkg}/`) ? imp.module.slice(opts.pkg.length + 1) : null;
      if (sub !== null) {
        if (sub && !isPublicSubpath(sub)) add("sunset-internal-import", imp.line, `import from "${imp.module}" reaches into package internals: import from "${opts.pkg}" (or its documented subpaths: styles.css, base.css, eslint, a component entry such as "${opts.pkg}/button").`);
        else for (const [loc, name] of imp.locals) sunsetLocals.set(loc, name);
      } else if (/sunset-ui\/(?:src|dist|lib)\b/.test(imp.module)) add("sunset-internal-import", imp.line, `import from "${imp.module}" reaches into package internals.`);
      else if (TOAST_MODULES.includes(imp.module)) add("raw-toast", imp.line, `import from "${imp.module}": call \`toast\` from "${opts.pkg}" instead (a second toast library never reaches Sunset's <Toaster/>).`);
      else if (isForeign(imp.module)) add("foreign-ui-import", imp.line, `import from "${imp.module}": another UI kit. Build UI only from "${opts.pkg}"; if it lacks what you need, submit_result with status 'blocked' naming the missing component.`);
    }

    if (/\.[jt]sx$/.test(f.path) || /\.[mc]?jsx?$/.test(f.path)) {
      for (const tag of parseJsxTags(code)) {
        const root = tag.name.split(".")[0]!;
        const isSunset = sunsetLocals.has(root);
        const tagName = isSunset ? (sunsetLocals.get(root) === "*" ? (tag.name.split(".")[1] ?? tag.name) : (sunsetLocals.get(root) === "default" ? root : sunsetLocals.get(root)!)) : tag.name;
        if (isSunset && !SEALED_EXEMPT_TAGS.has(tagName)) {
          for (const a of tag.attrs) {
            if (SEALED_PROP.test(a.name)) add("sealed-prop", a.line, `<${tag.name} ${a.name}=…>: Sunset components accept no styling props (dropped at runtime). Wrap it in your own <div> for layout, or use one of its variants/props.`);
          }
        } else if (!isSunset && /^[a-z]/.test(tag.name) && NATIVE_TO_SUNSET[tag.name]) {
          const sunsetName = NATIVE_TO_SUNSET[tag.name]!;
          if (known.size > 0 && !known.has(sunsetName)) continue;
          const type = tag.attrs.find((a) => a.name === "type")?.value;
          if (tag.name === "input" && type && INPUT_TYPES_ALLOWED.has(type)) continue;
          const onLine = f.added.has(tag.line) ? tag.line : undefined;
          if (onLine) add("native-control", onLine, `native <${tag.name}>: use <${sunsetName}> from "${opts.pkg}".`);
        }
      }
    }

    if (f.isNew && !TEST_FILE.test(f.path)) {
      const base = path.posix.basename(f.path).replace(/\.[^.]+$/, "");
      const pascal = base.replace(/(?:^|[-_ ])(\w)/g, (_m, c: string) => c.toUpperCase());
      const exported = [...code.matchAll(/\bexport\s+(?:default\s+)?(?:function|const|class)\s+([A-Z][\w$]*)/g)].map((m) => m[1]!);
      const clash = [pascal, ...exported].find((n) => known.has(n) && base !== "index");
      if (clash) add("handrolled-primitive", 1, `new file defines "${clash}", which "${opts.pkg}" already provides: use the package component (or ask for a variant/prop).`);
      else if (/(?:^|\/)components\/ui\//.test(f.path) && !/(?:^|\/)index\.[jt]sx?$/.test(f.path)) out.push({ rule: "handrolled-primitive", file: f.path, line: 1, message: `new file under components/ui/: that folder holds UI primitives, and "${opts.pkg}" is the only primitive source. Compose Sunset components instead.` });
    }
  }
  return out;
}

/** Violations as feedback text for the model (and the gate's detail): one line each, with the rule id. */
export function describeViolations(v: readonly UiViolation[], max = 30): string {
  const shown = v.slice(0, max).map((x) => `${x.file}:${x.line} [${x.rule}] ${x.message}`);
  return [...shown, ...(v.length > max ? [`... ${v.length - max} more`] : [])].join("\n");
}

/** Parse `git diff -U0` output into added line numbers per file, plus the set of new files. */
export function parseAddedLines(patch: string): { added: Map<string, Set<number>>; newFiles: Set<string> } {
  const added = new Map<string, Set<number>>();
  const newFiles = new Set<string>();
  let file: string | undefined;
  let isNew = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git")) {
      file = undefined;
      isNew = false;
    } else if (line.startsWith("new file mode")) isNew = true;
    else if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      file = p === "/dev/null" ? undefined : p.replace(/^b\//, "").replace(/^"|"$/g, "");
      if (file && isNew) newFiles.add(file);
    } else if (line.startsWith("@@") && file) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(line);
      if (!m) continue;
      const start = Number(m[1]);
      const n = m[2] === undefined ? 1 : Number(m[2]);
      const set = added.get(file) ?? new Set<number>();
      for (let i = 0; i < n; i++) set.add(start + i);
      added.set(file, set);
    }
  }
  return { added, newFiles };
}
