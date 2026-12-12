import { describe, expect, it } from "vitest";
import { PAGE_TEMPLATE, renderPage } from "../src/dashboard/page.ts";

const page = renderPage("TESTNONCE");
const css = [...page.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join("\n");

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
    expect(page.split("\n").length).toBeLessThan(1400);
  });
});

describe("dashboard page: theme and layout", () => {
  const js = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");

  it("has a light and a dark palette, defaulting to the OS and remembered per browser", () => {
    expect(css).toContain("color-scheme: light;");
    expect(css).toMatch(/:root\.dark \{ color-scheme: dark;/);
    for (const v of ["--bg", "--bg2", "--fg", "--mut", "--acc", "--ok", "--warn", "--bad"]) expect(css).toContain(v + ":");
    expect(js).toContain("prefers-color-scheme: dark");
    expect(js).toContain("sf.theme");
    expect(page).toContain('data-theme="light"');
    expect(page).toContain('data-theme="dark"');
  });

  it("uses system font stacks only (no web-font download)", () => {
    expect(css).toContain("--sans:");
    expect(css).toContain("--mono:");
    expect(css).not.toMatch(/@font-face/i);
  });

  it("respects reduced motion", () => {
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(css).toMatch(/@keyframes rise/);
  });

  it("every card can be minimized, maximized and resized on its own", () => {
    const cards = [...page.matchAll(/<section class="card[^"]*" data-page="[a-z]+" data-card="([a-z]+)"/g)].map((m) => m[1]);
    expect(cards).toEqual(["needs", "list", "detail", "runner", "funnel", "models", "repos", "newwo", "config"]);
    expect(css).toMatch(/\.card\.min \.cw \{ grid-template-rows: 0fr/);
    expect(css).toMatch(/\.card\.max \{ position: fixed/);
    expect(css).toMatch(/\.cb \{[^}]*resize: vertical/);
    expect(js).toContain("function setMin(");
    expect(js).toContain("function setMax(");
  });

  it("shows work orders by pipeline stage, as a module -> task tree, and as a table", () => {
    for (const v of ["board", "tree", "table"]) expect(page).toContain('data-view="' + v + '"');
    for (const id of ["board", "tree", "tablev", "rows", "family", "dhead"]) expect(page).toContain('id="' + id + '"');
    for (const stage of ["Triage", "Spec", "Tests", "Plan", "Implement", "Integrate", "Review", "Deliver", "Decompose"]) expect(js).toContain("l: '" + stage + "'");
  });

  it("has the repo onboarding form wired to POST /api/repos", () => {
    for (const id of ["obform", "ob-path", "ob-id", "ob-ref", "ob-link", "ob-paths", "ob-c-test", "ob-base", "ob-go", "replist"]) expect(page).toContain('id="' + id + '"');
    expect(page).toContain("'/api/repos'");
    expect(page).toContain("confirmRunClientCode");
  });

  it("never writes inline styles from JS (CSP: nonce'd stylesheet only)", () => {
    expect(js).not.toMatch(/\.style\./);
    expect(js).not.toMatch(/setAttribute\(\s*'style'/);
  });
});
