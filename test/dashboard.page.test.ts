import { describe, expect, it } from "vitest";
import { PAGE_TEMPLATE, renderPage } from "../src/dashboard/page.ts";

const page = renderPage("TESTNONCE");
const css = [...page.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");

const NAMED = (
  "aliceblue antiquewhite aqua aquamarine azure beige bisque blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan " +
  "darkblue darkcyan darkgoldenrod darkgreen darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkturquoise darkviolet deeppink deepskyblue " +
  "dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod green greenyellow honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon " +
  "lightblue lightcoral lightcyan lightgoldenrodyellow lightgreen lightpink lightsalmon lightseagreen lightskyblue lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue " +
  "mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered " +
  "orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna " +
  "skyblue slateblue snow springgreen steelblue tan teal thistle tomato turquoise violet wheat whitesmoke yellow yellowgreen linktext visitedtext activetext buttonface highlight highlighttext field accentcolor"
).split(" ");

/** Hex digits of a #rgb/#rgba/#rrggbb/#rrggbbaa colour -> true if r=g=b. */
function grayHex(hex: string): boolean {
  const d = hex.slice(1);
  if (d.length === 3 || d.length === 4) return d[0] === d[1] && d[1] === d[2];
  if (d.length === 6 || d.length === 8) return d.slice(0, 2) === d.slice(2, 4) && d.slice(2, 4) === d.slice(4, 6);
  return false;
}

describe("dashboard page: static security rules", () => {
  it("has no HTML sinks, javascript: urls, eval or inline handlers", () => {
    for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "javascript:"]) expect(page, sink).not.toContain(sink);
    expect(page).not.toMatch(/\son[a-z]+\s*=/i);
    expect(page).not.toMatch(/\sstyle\s*=/i);
    expect(page).toContain("textContent");
    expect(page).toContain("aria-live");
    expect(page).toContain("X-Factory-Action");
    expect(page).toContain("'Content-Type': 'application/json'");
  });

  it("every script and style tag carries the nonce; no external resources", () => {
    const tags = [...page.matchAll(/<(script|style)\b[^>]*>/g)].map((m) => m[0]);
    expect(tags.length).toBeGreaterThanOrEqual(2);
    for (const t of tags) expect(t, t).toContain('nonce="TESTNONCE"');
    expect(page).not.toMatch(/<script[^>]*\ssrc\s*=/i);
    for (const l of page.match(/<link\b[^>]*>/gi) ?? []) expect(l).toContain('href="data:,"'); // only the empty inline favicon (stops a /favicon.ico 404)
    expect(page).not.toMatch(/https?:\/\//i);
    expect(page).not.toMatch(/@import|\burl\(/i);
    expect(PAGE_TEMPLATE).toContain("%%NONCE%%");
    expect(page).not.toContain("%%NONCE%%");
  });

  it("rejects an unsafe nonce", () => {
    expect(() => renderPage('a"b')).toThrow();
  });

  it("stays bounded", () => {
    expect(page.split("\n").length).toBeLessThan(1100);
  });
});

describe("dashboard page: monochrome theme", () => {
  it("is light only: no dark scheme and no OS-driven switching", () => {
    expect(css).toContain("color-scheme: light;");
    expect(css).not.toContain("color-scheme: light dark");
    expect(css).not.toContain("prefers-color-scheme");
    expect(css).toContain("--bg: #fff;");
  });

  it("has the repo onboarding form wired to POST /api/repos", () => {
    for (const id of ["obform", "ob-path", "ob-id", "ob-ref", "ob-link", "ob-paths", "ob-c-test", "ob-base", "ob-go", "replist"]) expect(page).toContain('id="' + id + '"');
    expect(page).toContain("'/api/repos'");
    expect(page).toContain("confirmRunClientCode");
  });

  it("uses only grey colours in the CSS", () => {
    expect(css.length).toBeGreaterThan(500);
    const bad: string[] = [];
    for (const m of css.matchAll(/#[0-9a-fA-F]+\b/g)) if (!grayHex(m[0])) bad.push(m[0]);
    for (const m of css.matchAll(/\b(rgba?)\(([^)]*)\)/gi)) {
      const ch = m[2]!.split(/[\s,/]+/).filter(Boolean).slice(0, 3).map((x) => x.trim());
      if (!(ch.length === 3 && ch[0] === ch[1] && ch[1] === ch[2])) bad.push(m[0]);
    }
    for (const m of css.matchAll(/\b(hsla?)\(([^)]*)\)/gi)) {
      const ch = m[2]!.split(/[\s,/]+/).filter(Boolean);
      if (!/^0(%|deg)?$/.test(ch[1] ?? "x")) bad.push(m[0]);
    }
    // functional colours other than rgb/hsl/var are not allowed (hwb, lab, lch, oklab, oklch, color-mix, color())
    for (const m of css.matchAll(/\b(hwb|lab|lch|oklab|oklch|color-mix|color|light-dark)\(/gi)) bad.push(m[0]);
    // named colours: look at declaration values and selectors-free tokens
    const decls = [...css.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)(?=;|})/gi)];
    for (const [, prop, value] of decls) {
      if (prop!.startsWith("--") && !/^--(bg|fg|mut|bd|bd2|sel|pane)$/.test(prop!)) continue;
      const stripped = value!.replace(/#[0-9a-fA-F]+\b/g, " ").replace(/"[^"]*"/g, " ").replace(/\b(rgba?|hsla?)\([^)]*\)/gi, " ");
      for (const tok of stripped.toLowerCase().match(/[a-z]+/g) ?? []) if (NAMED.includes(tok) && !["transparent"].includes(tok)) bad.push(prop + ": " + tok);
    }
    expect(bad).toEqual([]);
  });

  it("rejects the LinkText keyword and detects colour in the checker itself", () => {
    expect(css).not.toMatch(/linktext/i);
    expect(grayHex("#fff")).toBe(true);
    expect(grayHex("#c60")).toBe(false);
    expect(grayHex("#3a7bd522")).toBe(false);
    expect(grayHex("#8884")).toBe(true);
    expect(grayHex("#e33")).toBe(false);
  });

  it("does not set colour through JS either", () => {
    const js = /<script[^>]*>([\s\S]*)<\/script>/.exec(page)![1]!;
    expect(js).not.toMatch(/\.style\./);
    expect(js).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
