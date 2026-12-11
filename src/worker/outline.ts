/**
 * `outline` tool: the declarations of one source file with their line numbers (exports, functions, classes, types,
 * top-level arrow functions, class methods; Python defs/classes), so a model reads a skeleton before a whole file and
 * then reads only the lines it needs (Agentless: skeletons localize better than full files). Line-based on purpose:
 * the factory's typescript 7 ships no JS compiler API, and a scanner works for any JS/TS/Python file, even a broken one.
 */
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

export const OUTLINE_MAX_ENTRIES = 200;
const LINE_CHARS = 160;
const NOT_METHODS = new Set(["if", "for", "while", "switch", "return", "catch", "function", "else", "do", "try", "with", "new", "await", "typeof", "super", "this"]);

const TS_PATTERNS: RegExp[] = [
  /^export\s+(?:\*|\{)/, // re-exports
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|abstract\s+class|interface|type|enum|const|let|var|namespace)\b/,
  /^export\s+default\b/,
  /^(?:declare\s+)?(?:async\s+)?function\*?\s+[\w$]+/,
  /^(?:abstract\s+)?class\s+[\w$]+/,
  /^(?:interface|type|enum|namespace)\s+[\w$]+/,
  /^(?:const|let)\s+[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>/,
  /^module\.exports\b|^exports\.[\w$]+\s*=/,
];
const METHOD = /^\s{2,4}(?:(?:public|private|protected|static|readonly|async|override|get|set)\s+)*\*?([\w$]+)\s*(?:<[^>]*>)?\s*\([^)]*\)?\s*(?::\s*[^{;]+)?\s*\{?\s*$/;
const PY_PATTERNS: RegExp[] = [/^\s{0,8}(?:async\s+)?def\s+\w+/, /^\s{0,4}class\s+\w+/];

/** Declaration lines of `text` as "L<n>: <line>". */
export function outlineText(text: string, file: string): string[] {
  const py = /\.pyi?$/.test(file);
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  let inClass = false;
  for (let i = 0; i < lines.length && out.length < OUTLINE_MAX_ENTRIES; i++) {
    const raw = lines[i]!;
    const t = raw.trim();
    if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("#")) continue;
    let hit = false;
    if (py) hit = PY_PATTERNS.some((re) => re.test(raw));
    else {
      if (!/^\s/.test(raw)) {
        hit = TS_PATTERNS.some((re) => re.test(t));
        inClass = /\bclass\s+[\w$]+/.test(t) && !t.endsWith("}");
      } else if (inClass) {
        const m = METHOD.exec(raw);
        hit = !!m && !NOT_METHODS.has(m[1]!);
      }
    }
    if (hit) out.push(`L${i + 1}: ${t.length > LINE_CHARS ? `${t.slice(0, LINE_CHARS)}...` : t}`);
  }
  return out;
}

export function outlineTool(cwd: string) {
  return defineTool({
    name: "outline",
    label: "Outline",
    description:
      "List the declarations of a source file (exports, functions, classes, types, methods) with line numbers. " +
      "Use it before reading a large file, then read only the line ranges you need.",
    promptSnippet: "Outline a source file (declarations + line numbers)",
    parameters: Type.Object({ path: Type.String({ description: "Repo-relative path of a .ts/.tsx/.js/.jsx/.mjs/.py file" }) }),
    async execute(_id, params) {
      const rel = String((params as { path?: unknown }).path ?? "");
      const abs = path.resolve(cwd, rel);
      const inside = path.relative(path.resolve(cwd), abs);
      if (!rel || inside.startsWith("..") || path.isAbsolute(inside)) return { content: [{ type: "text", text: `"${rel}" is outside the project` }], details: {}, isError: true };
      let text: string;
      try {
        text = fs.readFileSync(abs, "utf8");
      } catch {
        return { content: [{ type: "text", text: `"${rel}" does not exist` }], details: {}, isError: true };
      }
      const entries = outlineText(text, rel);
      const total = text.split(/\r?\n/).length;
      const body = entries.length ? entries.join("\n") : "(no declarations found: read the file instead)";
      return { content: [{ type: "text", text: `${rel} (${total} lines)\n${body}${entries.length >= OUTLINE_MAX_ENTRIES ? "\n... (truncated)" : ""}` }], details: {} };
    },
  });
}
