import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { applyBootstrap, bootstrapBranchName, planBootstrap, BOOTSTRAP_COMMIT_MESSAGE } from "../src/uikit/bootstrap.ts";

const PKG = "@coditas-ai/sunset-ui";
const kit = { package: PKG, registry: "https://npm.therixai.com/" };
const files = (m: Record<string, string>) => (rel: string) => m[rel];
const pj = (o: object, indent = 2) => `${JSON.stringify(o, null, indent)}\n`;

const VITE_MAIN = `import React from "react";\nimport ReactDOM from "react-dom/client";\nimport App from "./App";\n\nReactDOM.createRoot(document.getElementById("root")!).render(\n  <React.StrictMode>\n    <App />\n  </React.StrictMode>\n);\n`;
const NEXT_LAYOUT = `import type { ReactNode } from "react"\n\nexport default function RootLayout({ children }: { children: ReactNode }) {\n  return (\n    <html lang="en">\n      <body>{children}</body>\n    </html>\n  )\n}\n`;

describe("planBootstrap", () => {
  it("Vite app: pins the kit, adds missing peers sorted, registry line without a token, wraps the render call, adds the test helper", () => {
    const plan = planBootstrap({
      read: files({ "package.json": pj({ name: "a", dependencies: { react: "^19.2.0", "react-dom": "^19.2.0", zod: "^3" }, devDependencies: { "@testing-library/react": "^16", typescript: "^5" } }), "src/main.tsx": VITE_MAIN }),
      kit,
      version: "0.18.2",
    });
    expect(plan.detected).toEqual({ framework: "vite-or-cra", entry: "src/main.tsx" });
    const byPath = Object.fromEntries(plan.edits.map((e) => [e.path, e]));
    expect(Object.keys(byPath).sort()).toEqual([".npmrc", "package.json", "src/main.tsx", "src/test-utils/renderWithSunset.tsx"]);
    const deps = JSON.parse(byPath["package.json"]!.content).dependencies;
    expect(Object.keys(deps)).toEqual([PKG, "react", "react-dom", "recharts", "zod"]);
    expect(deps[PKG]).toBe("0.18.2");
    expect(deps.react).toBe("^19.2.0");
    expect(byPath[".npmrc"]!.content).toBe(`@coditas-ai:registry=https://npm.therixai.com/\n`);
    expect(byPath[".npmrc"]!.content).not.toMatch(/_authToken/);
    const main = byPath["src/main.tsx"]!.content;
    expect(main).toContain(`import { SunsetProvider } from "${PKG}";`);
    expect(main).toContain(`import "${PKG}/styles.css";`);
    expect(main).toContain(`import "${PKG}/base.css";`);
    expect(main.indexOf("<SunsetProvider")).toBeLessThan(main.indexOf("<React.StrictMode>"));
    expect(main).toContain("</SunsetProvider>");
    expect(main).toContain("<App />");
    expect(byPath["src/test-utils/renderWithSunset.tsx"]!.content).toContain("SunsetProvider");
    expect(plan.manual.join(" ")).toContain("lockfile");
  });

  it("Next app router: wraps {children} and imports styles", () => {
    const plan = planBootstrap({ read: files({ "package.json": pj({ dependencies: { next: "15", react: "^19.2.0", "react-dom": "^19.2.0", recharts: "^3.8.0" } }), "src/app/layout.tsx": NEXT_LAYOUT }), kit, version: "0.18.2" });
    expect(plan.detected).toEqual({ framework: "next-app", entry: "src/app/layout.tsx" });
    const layout = plan.edits.find((e) => e.path === "src/app/layout.tsx")!.content;
    expect(layout).toContain(`<SunsetProvider theme="system">{children}</SunsetProvider>`);
    expect(layout).toContain(`import "${PKG}/styles.css"`);
    expect(plan.edits.some((e) => e.path.includes("renderWithSunset"))).toBe(false);
  });

  it("is idempotent: an already bootstrapped repo yields nothing", () => {
    const first = planBootstrap({ read: files({ "package.json": pj({ dependencies: { react: "^19.2.0", "react-dom": "^19.2.0" } }), "src/main.tsx": VITE_MAIN }), kit, version: "0.18.2" });
    const state: Record<string, string> = { ".npmrc": "" };
    for (const e of first.edits) state[e.path] = e.content;
    const second = planBootstrap({ read: files(state), kit, version: "0.18.2" });
    expect(second.edits).toEqual([]);
    expect(second.manual.join(" ")).not.toContain("lockfile");
    expect(second.alreadyDone).toBe(true);
  });

  it("appends the registry line to an existing .npmrc and keeps a registry that is already set", () => {
    const base = { "package.json": pj({ dependencies: {} }) };
    const a = planBootstrap({ read: files({ ...base, ".npmrc": "save-exact=true" }), kit, version: "1.0.0" }).edits.find((e) => e.path === ".npmrc")!;
    expect(a.content).toBe(`save-exact=true\n@coditas-ai:registry=https://npm.therixai.com/\n`);
    expect(a.created).toBe(false);
    const b = planBootstrap({ read: files({ ...base, ".npmrc": "@coditas-ai:registry=https://x/\n" }), kit, version: "1.0.0" });
    expect(b.edits.some((e) => e.path === ".npmrc")).toBe(false);
  });

  it("never upgrades React: reports it as manual", () => {
    const plan = planBootstrap({ read: files({ "package.json": pj({ dependencies: { react: "^18.2.0", "react-dom": "^18.2.0" } }) }), kit, version: "0.18.2" });
    expect(JSON.parse(plan.edits.find((e) => e.path === "package.json")!.content).dependencies.react).toBe("^18.2.0");
    expect(plan.manual.join(" ")).toContain("below the required ^19.2");
  });

  it("keeps tab indentation and reports unknown entry layouts and missing package.json instead of guessing", () => {
    const tab = planBootstrap({ read: files({ "package.json": `{\n\t"dependencies": {}\n}\n` }), kit, version: "1.0.0" });
    expect(tab.edits.find((e) => e.path === "package.json")!.content).toContain(`\n\t"dependencies"`);
    expect(tab.detected.framework).toBe("unknown");
    expect(tab.manual.join(" ")).toContain("no known app entry");
    const none = planBootstrap({ read: files({}), kit, version: "1.0.0" });
    expect(none.edits).toEqual([]);
    expect(none.manual.join(" ")).toContain("no package.json");
  });

  it("leaves a non-JSX render call to the human", () => {
    const plan = planBootstrap({ read: files({ "package.json": pj({ dependencies: {} }), "src/main.tsx": `root.render(makeApp())\n` }), kit, version: "1.0.0" });
    expect(plan.edits.some((e) => e.path === "src/main.tsx")).toBe(false);
    expect(plan.manual.join(" ")).toContain("not plain JSX");
  });
});

describe("applyBootstrap", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const sh = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });

  it("puts one specific commit on factory-ui-bootstrap/<repo> in the cache and leaves the client checkout untouched", () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-src-"));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-data-"));
    dirs.push(src, data);
    sh(src, "init", "-q", "-b", "main");
    sh(src, "config", "user.email", "t@t");
    sh(src, "config", "user.name", "t");
    fs.mkdirSync(path.join(src, "src"));
    fs.writeFileSync(path.join(src, "package.json"), pj({ name: "app", dependencies: { react: "^19.2.0", "react-dom": "^19.2.0" } }));
    fs.writeFileSync(path.join(src, "src/main.tsx"), VITE_MAIN);
    sh(src, "add", "-A");
    sh(src, "commit", "-q", "-m", "app");
    const before = sh(src, "status", "--porcelain").stdout;

    const r = applyBootstrap({ dataDir: data, repoId: "app", sourcePath: src, kit, version: "0.18.2" });
    expect(r.branch).toBe(bootstrapBranchName("app"));
    expect(r.plan.edits.map((e) => e.path).sort()).toEqual([".npmrc", "package.json", "src/main.tsx"]);
    const log = sh(r.cache, "log", "--format=%s", "-1", r.branch!).stdout.trim();
    expect(log).toBe(BOOTSTRAP_COMMIT_MESSAGE(PKG, "0.18.2"));
    expect(sh(r.cache, "show", `${r.branch}:package.json`).stdout).toContain(`"${PKG}": "0.18.2"`);
    expect(sh(r.cache, "rev-list", "--count", `${r.baseSha}..${r.branch}`).stdout.trim()).toBe("1");
    expect(sh(src, "status", "--porcelain").stdout).toBe(before);
    expect(sh(src, "branch", "--list", r.branch!).stdout.trim()).toBe("");
    expect(sh(r.cache, "worktree", "list").stdout.trim().split("\n")).toHaveLength(1);

    // Running again from the same base moves the branch to an equivalent single commit (same tree, no stacking).
    const firstTree = sh(r.cache, "rev-parse", `${r.sha}^{tree}`).stdout.trim();
    const again = applyBootstrap({ dataDir: data, repoId: "app", sourcePath: src, kit, version: "0.18.2" });
    expect(sh(r.cache, "rev-parse", `${again.branch}^{tree}`).stdout.trim()).toBe(firstTree);
    expect(sh(r.cache, "rev-list", "--count", `${again.baseSha}..${again.branch}`).stdout.trim()).toBe("1");
  });
});
