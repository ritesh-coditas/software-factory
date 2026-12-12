import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runGates } from "../src/gates/index.ts";
import { checkUiKit } from "../src/gates/uikit.ts";
import { verifyToolchain } from "../src/pipeline/envsetup.ts";
import { integrationGateDefs, taskGateDefs, uiKitGateCtx } from "../src/pipeline/gatedefs.ts";
import { DEFAULT_REVIEW_CHECKS } from "../src/pipeline/config.ts";
import { reviewChecksFor } from "../src/pipeline/review.ts";
import { RepoConfigSchema } from "../src/schemas/index.ts";
import { buildCatalog, catalogSummary, describeComponent, searchCatalog } from "../src/uikit/catalog.ts";
import { uiKitOnboardWarnings } from "../src/uikit/onboard.ts";
import { classifyRegistryProbe, preflightCmd } from "../src/uikit/preflight.ts";
import { uiGapOf, uiKitRules, uiKitStageAddendum } from "../src/uikit/rules.ts";
import { parseAddedLines, parseJsxTags, scanUiKit, type UiScanFile } from "../src/uikit/scan.ts";
import { buildUserPrompt } from "../src/worker/prompt.ts";

const PKG = "@coditas-ai/sunset-ui";
const COMPONENTS = ["Button", "Dialog", "DialogContent", "DialogHeader", "Input", "Select", "Table", "Textarea", "Card"];
const all = (content: string): ReadonlySet<number> => new Set(content.split("\n").map((_l, i) => i + 1));
const file = (p: string, content: string, over: Partial<UiScanFile> = {}): UiScanFile => ({ path: p, content, added: all(content), isNew: false, ...over });
const rules = (files: UiScanFile[]) => scanUiKit(files, { pkg: PKG, components: COMPONENTS }).map((v) => v.rule);

describe("ui_kit scanner", () => {
  it("passes plain Sunset usage with a wrapper div for layout", () => {
    const src = `import { Button, Dialog } from "${PKG}"\nexport const A = () => (\n  <div className="mt-4">\n    <Button variant="primary" onClick={go}>Save</Button>\n  </div>\n)\n`;
    expect(rules([file("src/A.tsx", src)])).toEqual([]);
  });

  it("flags className/style/asChild/render on a Sunset component, also across lines and via alias or namespace", () => {
    const src = `import { Button as B } from "${PKG}"\nimport * as S from "${PKG}"\nexport const A = () => (\n  <>\n    <B\n      variant="x"\n      className="w-full"\n    />\n    <S.Dialog style={{ a: 1 }} />\n    <B asChild render={() => null} />\n  </>\n)\n`;
    const v = scanUiKit([file("src/A.tsx", src)], { pkg: PKG, components: COMPONENTS });
    expect(v.filter((x) => x.rule === "sealed-prop").map((x) => x.line)).toEqual([7, 9, 10, 10]);
  });

  it("allows className on non-Sunset tags and on the structurally exempt triggers", () => {
    const src = `import { HoverCardTrigger } from "${PKG}"\nexport const A = () => <div className="x"><HoverCardTrigger asChild /></div>\n`;
    expect(rules([file("src/A.tsx", src)])).toEqual([]);
  });

  it("flags native controls Sunset replaces, but not hidden/file inputs or unknown elements", () => {
    const src = `export const A = () => (\n  <form>\n    <button type="submit">Go</button>\n    <input type="text" />\n    <input type="hidden" name="a" />\n    <input type="file" />\n    <span />\n  </form>\n)\n`;
    const v = scanUiKit([file("src/A.tsx", src)], { pkg: PKG, components: COMPONENTS });
    expect(v.map((x) => `${x.rule}@${x.line}`)).toEqual(["native-control@3", "native-control@4"]);
  });

  it("does not flag a native tag when the kit has no equivalent", () => {
    const src = `export const A = () => <progress value={1} />\n`;
    expect(rules([file("src/A.tsx", src)])).toEqual([]);
  });

  it("flags foreign UI kits, raw toast libs and internal imports", () => {
    const src = `import { Button } from "@mui/material"\nimport * as D from "@radix-ui/react-dialog"\nimport { toast } from "sonner"\nimport x from "${PKG}/src/components/ui/button"\nimport "${PKG}/styles.css"\nimport "${PKG}/base.css"\nimport { Input } from "${PKG}"\nimport antd from "antd"\n`;
    expect(rules([file("src/A.tsx", src)])).toEqual(["foreign-ui-import", "foreign-ui-import", "raw-toast", "sunset-internal-import", "foreign-ui-import"]);
  });

  it("judges only ADDED lines: pre-existing violations are not blamed", () => {
    const src = `import { Button } from "${PKG}"\nexport const Old = () => <Button className="legacy" />\nexport const New = () => <Button />\n`;
    expect(rules([file("src/A.tsx", src, { added: new Set([3]) })])).toEqual([]);
    expect(rules([file("src/A.tsx", src, { added: new Set([2]) })])).toEqual(["sealed-prop"]);
  });

  it("flags a new file that re-implements a kit component, or sits in components/ui", () => {
    const btn = file("src/components/Button.tsx", `export function Button() { return null }\n`, { isNew: true });
    const prim = file("src/components/ui/fancy.tsx", `export const Fancy = () => null\n`, { isNew: true });
    const ok = file("src/components/OrderForm.tsx", `export const OrderForm = () => null\n`, { isNew: true });
    expect(rules([btn])).toEqual(["handrolled-primitive"]);
    expect(rules([prim])).toEqual(["handrolled-primitive"]);
    expect(rules([ok])).toEqual([]);
    expect(rules([{ ...btn, isNew: false }])).toEqual([]);
  });

  it("flags CSS that targets Sunset internals", () => {
    const css = file("src/a.css", `.card .sn-button { color: red }\n[data-slot="dialog"] { top: 0 }\n.mine { color: red }\n`);
    expect(rules([css])).toEqual(["css-restyle", "css-restyle"]);
  });

  it("ignores comments and generic arrows when finding tags", () => {
    const src = `// <button>old</button>\n/* <input /> */\nconst f = <T,>(x: T) => x\nconst ok = a < b\n`;
    expect(rules([file("src/A.tsx", src)])).toEqual([]);
    expect(parseJsxTags("const a = <Foo a=\"1\" b={{ c: '>' }} />").map((t) => [t.name, t.attrs.map((a) => a.name)])).toEqual([["Foo", ["a", "b"]]]);
  });

  it("parses git -U0 hunks into added line numbers and new files", () => {
    const patch = ["diff --git a/x.tsx b/x.tsx", "--- a/x.tsx", "+++ b/x.tsx", "@@ -1,0 +2,2 @@", "+a", "+b", "@@ -9 +11 @@", "+c", "diff --git a/n.tsx b/n.tsx", "new file mode 100644", "--- /dev/null", "+++ b/n.tsx", "@@ -0,0 +1,2 @@", "+q", "+r"].join("\n");
    const r = parseAddedLines(patch);
    expect([...r.added.get("x.tsx")!]).toEqual([2, 3, 11]);
    expect([...r.newFiles]).toEqual(["n.tsx"]);
  });
});

describe("ui_kit gate on a real git diff", () => {
  let dir = "";
  const sh = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "uikit-gate-"));
    sh("init", "-q");
    sh("config", "user.email", "t@t");
    sh("config", "user.name", "t");
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src/Old.tsx"), `import { Button } from "${PKG}"\nexport const Old = () => <Button className="legacy" />\n`);
    sh("add", "-A");
    sh("commit", "-q", "-m", "base");
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("passes a clean change, blames only what was added, and reports through runGates", async () => {
    const base = sh("rev-parse", "HEAD").stdout.trim();
    fs.writeFileSync(path.join(dir, "src/New.tsx"), `import { Button } from "${PKG}"\nexport const N = () => <div><Button /></div>\n`);
    expect(checkUiKit({ cwd: dir, baseRef: base, pkg: PKG, components: COMPONENTS }).ok).toBe(true);

    fs.appendFileSync(path.join(dir, "src/Old.tsx"), `export const Bad = () => <button>x</button>\n`);
    fs.writeFileSync(path.join(dir, "src/Raw.tsx"), `import { Dialog } from "@headlessui/react"\n`);
    const r = checkUiKit({ cwd: dir, baseRef: base, pkg: PKG, components: COMPONENTS });
    expect(r.violations.map((v) => `${v.file}:${v.rule}`).sort()).toEqual(["src/Old.tsx:native-control", "src/Raw.tsx:foreign-ui-import"]);

    const repo = RepoConfigSchema.parse({ repoId: "r", name: "r", sourcePath: dir, defaultBranch: "main", headSha: "x", stack: "node", commands: {}, map: { fileCount: 0, byExtension: {}, topDirs: [], testDirs: [], sourceRoots: [] }, warnings: [], onboardedAt: "now", uiKit: { enforce: "strict" } });
    const defs = taskGateDefs(repo).filter((d) => d.name === "ui_kit");
    const out = await runGates({ defs, cwd: dir, ctx: { baseRef: base, uiKit: { package: PKG, components: COMPONENTS } } });
    expect(out[0]).toMatchObject({ name: "ui_kit", status: "fail", required: true });
    expect(out[0]!.outputTail).toContain("[native-control]");
  });
});

describe("gate and review wiring", () => {
  const mk = (uiKit?: object) => RepoConfigSchema.parse({ repoId: "r", name: "r", sourcePath: "/x", defaultBranch: "main", headSha: "x", stack: "node", commands: {}, map: { fileCount: 0, byExtension: {}, topDirs: [], testDirs: [], sourceRoots: [] }, warnings: [], onboardedAt: "now", ...(uiKit ? { uiKit } : {}) });

  it("adds ui_kit gates only when the repo has a UI kit; warn = optional, off = none", () => {
    expect(taskGateDefs(mk()).some((d) => d.name === "ui_kit")).toBe(false);
    expect(integrationGateDefs(mk()).some((d) => d.name === "ui_kit")).toBe(false);
    expect(taskGateDefs(mk({}))).toContainEqual(expect.objectContaining({ name: "ui_kit", required: true }));
    expect(integrationGateDefs(mk({}), undefined, "delivery")).toContainEqual(expect.objectContaining({ name: "ui_kit", phase: "delivery" }));
    expect(taskGateDefs(mk({ enforce: "warn" })).find((d) => d.name === "ui_kit")!.required).toBe(false);
    expect(taskGateDefs(mk({ enforce: "off" })).some((d) => d.name === "ui_kit")).toBe(false);
    expect(uiKitGateCtx(mk(), "/nowhere")).toEqual({});
  });

  it("review: ui_kit check only for UI repos whose diff touches UI files", () => {
    expect(DEFAULT_REVIEW_CHECKS).not.toContain("ui_kit");
    expect(reviewChecksFor(DEFAULT_REVIEW_CHECKS, {}, ["a.tsx"])).toEqual([...DEFAULT_REVIEW_CHECKS]);
    expect(reviewChecksFor(DEFAULT_REVIEW_CHECKS, { uiKit: { enforce: "strict" } }, ["a.ts", "b.md"])).toEqual([...DEFAULT_REVIEW_CHECKS]);
    expect(reviewChecksFor(DEFAULT_REVIEW_CHECKS, { uiKit: { enforce: "strict" } }, ["a.tsx"])).toEqual([...DEFAULT_REVIEW_CHECKS, "ui_kit"]);
    expect(reviewChecksFor(DEFAULT_REVIEW_CHECKS, { uiKit: { enforce: "off" } }, ["a.tsx"])).toEqual([...DEFAULT_REVIEW_CHECKS]);
  });
});

describe("catalog from an installed package", () => {
  let root = "";
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "uikit-cat-"));
    const d = path.join(root, "node_modules", "@coditas-ai", "sunset-ui");
    fs.mkdirSync(path.join(d, "dist"), { recursive: true });
    fs.writeFileSync(path.join(d, "package.json"), JSON.stringify({ name: PKG, version: "0.18.2", types: "./dist/index.d.ts" }));
    fs.writeFileSync(path.join(d, "dist", "index.d.ts"), `export * from "./button";\nexport { Dialog, DialogContent } from "./dialog";\nexport declare function toast(): void;\n`);
    fs.writeFileSync(path.join(d, "dist", "button.d.ts"), `export interface ButtonProps {\n  variant?: "a" | "b";\n  fullWidth?: boolean;\n  square?: boolean;\n}\nexport declare const Button: (p: ButtonProps) => null;\n`);
    fs.writeFileSync(path.join(d, "dist", "dialog.d.ts"), `export declare const Dialog: () => null;\nexport declare const DialogContent: () => null;\n`);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("reads component names and props from the types, and searches/describes them", () => {
    const c = buildCatalog(root, PKG);
    expect(c).toMatchObject({ version: "0.18.2", source: "types" });
    expect(c.components.map((x) => x.name)).toEqual(["Button", "Dialog", "DialogContent"]);
    expect(c.components[0]!.props).toEqual(["variant", "fullWidth", "square"]);
    expect(searchCatalog(c, "a modal").map((h) => h.name)).toContain("Dialog");
    expect(searchCatalog(c, "button").map((h) => h.name)).toEqual(["Button"]);
    expect(describeComponent(c, "button")).toContain("props: variant, fullWidth, square");
    expect(describeComponent(c, "dialog")).toContain("related parts: DialogContent");
    expect(catalogSummary(c)).toContain("- Dialog (+ Content)");
  });

  it("prefers a components.json manifest and reports a missing package as source none", () => {
    const d = path.join(root, "node_modules", "@coditas-ai", "sunset-ui");
    fs.writeFileSync(path.join(d, "components.json"), JSON.stringify({ components: [{ name: "Card", props: ["padding"], variants: { tone: ["a", "b"] } }] }));
    const c = buildCatalog(root, PKG);
    expect(c.source).toBe("manifest");
    expect(describeComponent(c, "Card")).toContain("tone: a | b");
    fs.rmSync(path.join(d, "components.json"));
    expect(buildCatalog(root, "@x/missing")).toMatchObject({ source: "none", components: [] });
  });

  it("verifyToolchain requires the kit inside the environment at the pinned version", () => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { [PKG]: "0.18.2" } }));
    expect(verifyToolchain(root, { package: PKG, version: "0.18.2" }).problems.filter((p) => /pins|not installed in the environment$|outside the environment/.test(p) && !p.startsWith("react"))).toEqual([]);
    expect(verifyToolchain(root, { package: PKG, version: "0.99.0" }).problems.join(" ")).toContain("pins 0.99.0");
    expect(verifyToolchain(root, { package: PKG }).toolchain[PKG]).toBe("0.18.2");
    expect(verifyToolchain(root, { package: PKG }).problems.join(" ")).toContain("react");
  });
});

describe("registry preflight, onboarding warnings, prompts", () => {
  const kit = { package: PKG, version: "0.18.2", registry: "https://npm.therixai.com/" };
  it("names an expired token plainly and classifies other failures", () => {
    expect(preflightCmd(kit)).toBe(`npm view ${PKG}@0.18.2 version --registry https://npm.therixai.com/`);
    expect(classifyRegistryProbe(0, "0.18.2\n", false, kit)).toEqual({ ok: true, version: "0.18.2" });
    const expired = classifyRegistryProbe(1, "npm error code E401\nUnable to authenticate", false, kit);
    expect(expired.ok).toBe(false);
    expect(expired.message).toContain("token missing or expired");
    expect(expired.message).toContain("30 days");
    expect(expired.message).not.toMatch(/_authToken=[A-Za-z0-9]{6}/);
    expect(classifyRegistryProbe(1, "npm error code E404", false, kit).message).toContain("not found");
    expect(classifyRegistryProbe(1, "getaddrinfo ENOTFOUND", false, kit).message).toContain("cannot reach");
    expect(classifyRegistryProbe(null, "", true, kit).message).toContain("did not answer");
  });

  it("warns at onboarding about react, peers, missing dependency, mode and token", () => {
    const k = RepoConfigSchema.shape.uiKit.unwrap().parse({});
    const w = uiKitOnboardWarnings(JSON.stringify({ dependencies: { react: "^18.2.0", "react-dom": "^18.2.0" } }), k, { envMode: "link", setupEnv: [] }).join("\n");
    expect(w).toContain("below the required ^19");
    expect(w).toContain("recharts");
    expect(w).toContain("not a dependency yet");
    expect(w).toContain('mode is "link"');
    expect(w).toContain("NPM_TOKEN");
    const ok = uiKitOnboardWarnings(JSON.stringify({ dependencies: { react: "^19.0.0", "react-dom": "^19.0.0", recharts: "^3.8.0", [PKG]: "0.18.2" } }), k, { envMode: "install", setupEnv: ["NPM_TOKEN"] });
    expect(ok).toHaveLength(1);
  });

  it("puts the rules and the sunset tool only on UI tasks", () => {
    const base = { id: "t", cwd: ".", goal: "do it", filesWhitelist: ["a.tsx"], budget: { maxTurns: 5, maxTokens: 1000, timeoutMs: 1000 } };
    expect(buildUserPrompt(base)).not.toContain("UI kit");
    const p = buildUserPrompt({ ...base, uiKit: { package: PKG } });
    expect(p).toContain("# UI kit");
    expect(p).toContain("className");
    expect(p).toContain("uiGap:");
    expect(buildUserPrompt({ ...base, mode: "explore", uiKit: { package: PKG } })).toContain("`reuse`");
    expect(uiKitRules({ package: PKG }, "author").join("\n")).toContain("SunsetProvider");
    expect(uiKitStageAddendum(undefined, "plan")).toBe("");
    expect(uiKitStageAddendum({ package: PKG, enforce: "off" }, "plan")).toBe("");
    expect(uiKitStageAddendum({ package: PKG, enforce: "strict" }, "plan")).toContain("never plan a task that creates");
  });

  it("extracts the missing component of a uiGap block", () => {
    expect(uiGapOf("uiGap: DateRangePicker with presets")).toBe("DateRangePicker with presets");
    expect(uiGapOf("I am blocked")).toBeUndefined();
  });
});
