import path from "node:path";

/** Convert a glob (`**`, `*`, `?`) to an anchored RegExp matching forward-slash relative paths. */
export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        // `**/` matches zero or more directories; trailing `**` matches anything
        if (g[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(relPath: string, globs: readonly string[]): boolean {
  const p = relPath.replace(/\\/g, "/");
  return globs.some((g) => globToRegExp(g).test(p));
}

/** Resolve `target` against `cwd`; returns forward-slash relative path, or null if it escapes cwd. */
export function relativeInside(cwd: string, target: string): string | null {
  const abs = path.resolve(cwd, target);
  const rel = path.relative(path.resolve(cwd), abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, "/");
}

export type ScopeVerdict =
  | { ok: true; rel: string }
  | { ok: false; kind: "outside_cwd" | "protected" | "not_whitelisted"; rel?: string };

export function checkWriteScope(
  cwd: string,
  target: string,
  whitelist: readonly string[],
  protectedGlobs: readonly string[],
): ScopeVerdict {
  const rel = relativeInside(cwd, target);
  if (rel === null) return { ok: false, kind: "outside_cwd" };
  if (matchesAny(rel, protectedGlobs)) return { ok: false, kind: "protected", rel };
  if (!matchesAny(rel, whitelist)) return { ok: false, kind: "not_whitelisted", rel };
  return { ok: true, rel };
}
