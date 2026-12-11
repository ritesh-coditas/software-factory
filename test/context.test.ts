import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildContextPack, extractTerms, type ContextPackOptions } from "../src/pipeline/context.ts";
import { RepoConfigSchema, type RepoConfig } from "../src/schemas/index.ts";
import { INTENT_TEXT, makeClientRepo } from "./helpers/pipelineFixture.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function repoCfg(over: Partial<RepoConfig> = {}): RepoConfig {
  return RepoConfigSchema.parse({
    repoId: "client",
    name: "client",
    sourcePath: "/nowhere",
    defaultBranch: "main",
    headSha: "0".repeat(40),
    stack: "node (npm)",
    commands: {
      build: { cmd: "npm run build" },
      typecheck: { cmd: "npx tsc --noEmit" },
      lint: { cmd: "npm run lint" },
      test: { cmd: "npm test", baseline: "pass" },
      testTargeted: "node --test {files}",
    },
    map: { fileCount: 5, byExtension: { ".js": 3 }, topDirs: ["src", "test"], testDirs: ["test"], sourceRoots: ["src"] },
    warnings: ["baseline lint is red"],
    onboardedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  });
}

let root: string;
let client: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-ctx-"));
  client = makeClientRepo(root);
  const w = (rel: string, content: string | Buffer) => {
    const abs = path.join(client, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  w("src/config.js", `export const name = "x";\nconst apiKey = "abcd1234efgh5678zzzz";\nexport const slugifyConfig = { sep: "-" };\n`);
  w("src/keyblock.js", `// slugify key\nconst k = \`\n-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----\n\`;\n`);
  w(".env", "SECRET=topsecretvalue-slugify\n");
  w("deploy.pem", "-----BEGIN CERTIFICATE-----\npemmarker-slugify\n");
  w("package-lock.json", `{"lockfile-marker":"slugify"}\n`);
  w("node_modules/dep/index.js", "// slugify vendored-marker\n");
  w("dist/out.js", "// slugify dist-marker\n");
  w("assets/blob.dat", Buffer.concat([Buffer.from("slugify binary-marker"), Buffer.from([0, 1, 2, 3])]));
  w("src/huge.js", "// slugify huge-marker\n" + "x".repeat(250_000) + "\n");
  w("src/greet.js", `export const greet = (n) => "hello " + n;\n`);
  w("CONTRIBUTING.md", "# Contributing\n\nUse tabs? No: 2 spaces.\n");
  git(client, ["add", "-A"]);
  git(client, ["commit", "-q", "-m", "more files"]);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const refSrc = (): ContextPackOptions["source"] => ({ kind: "ref", repoDir: client, ref: "main" });
const dirSrc = (): ContextPackOptions["source"] => ({ kind: "dir", dir: client });

describe("extractTerms", () => {
  it("splits camelCase, snake_case and kebab-case keeping compound and parts", () => {
    expect(extractTerms("fetchUserProfile")).toEqual(["fetchuserprofile", "fetch", "user", "profile"]);
    expect(extractTerms("max_retry_count")).toEqual(["max_retry_count", "max", "retry", "count"]);
    expect(extractTerms("dark-mode")).toEqual(["dark-mode", "dark", "mode"]);
    expect(extractTerms("XMLParser")).toEqual(["xmlparser", "xml", "parser"]);
  });

  it("drops stopwords, short words and pure digits, dedupes, lowercases", () => {
    const t = extractTerms("The quick AND the dead for 123 foo quick FOO ab");
    expect(t).toEqual(["quick", "dead", "foo"]);
  });

  it("caps query-derived terms at 24 and appends extras", () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`);
    const t = extractTerms(words.join(" "));
    expect(t).toHaveLength(24);
    const t2 = extractTerms(words.join(" "), ["Extra-Term", "wordaax"]);
    expect(t2).toHaveLength(25);
    expect(t2[24]).toBe("extra-term");
  });

  it("handles empty input", () => {
    expect(extractTerms("")).toEqual([]);
  });
});

describe("buildContextPack", () => {
  it("conventions section has commands, warnings, README head and roots", () => {
    const p = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "slugify" });
    expect(p.sections[0]!.name).toBe("Conventions");
    expect(p.text).toContain("## Conventions");
    expect(p.text).toContain("npm run build");
    expect(p.text).toContain("npx tsc --noEmit");
    expect(p.text).toContain("npm run lint");
    expect(p.text).toContain("npm test");
    expect(p.text).toContain("node --test {files}");
    expect(p.text).toContain("baseline lint is red");
    expect(p.text).toContain("node (npm)");
    expect(p.text).toContain("Conventions: ES modules, 2-space indent");
    expect(p.text).toContain("Use tabs? No: 2 spaces.");
    expect(p.text).toContain("src");
    expect(p.sections.map((s) => s.name)).toEqual(["Conventions", "Repo map", "Relevant files"]);
  });

  it("ranks src/slug.js first for a slugify query and renders numbered fenced content", () => {
    const p = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "slugify" });
    // "slugify" also appears in src/config.js and src/keyblock.js; the file-stem relation (slug ~ slugify) breaks the tie.
    expect(p.files[0]).toBe("src/slug.js");
    expect(p.files).toContain("src/config.js");
    const q = buildContextPack({ repo: repoCfg(), source: refSrc(), query: INTENT_TEXT });
    expect(q.files[0]).toBe("src/slug.js");
    expect(q.text).toContain("### src/slug.js");
    expect(q.text).toMatch(/1: export function slugify\(s\) \{/);
    expect(q.text).toMatch(/```/);
  });

  it("finds files by path terms even without content hits", () => {
    const p = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "greet" });
    expect(p.files).toEqual(["src/greet.js"]);
  });

  it("puts pinned files first, ignores missing / escaping / unsafe pins", () => {
    const p = buildContextPack({
      repo: repoCfg(),
      source: refSrc(),
      query: "slugify",
      pinnedFiles: ["src/util.js", "does/not/exist.js", "../outside.txt", "/etc/passwd", "C:/Windows/win.ini", ".env", "src\\greet.js"],
    });
    expect(p.files[0]).toBe("src/util.js");
    expect(p.files[1]).toBe("src/greet.js");
    expect(p.files).not.toContain("does/not/exist.js");
    expect(p.files).not.toContain(".env");
    expect(p.files.some((f) => f.includes(".."))).toBe(false);
  });

  it("respects maxFiles", () => {
    const p = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "slugify clamp hello export", maxFiles: 2 });
    expect(p.files.length).toBeLessThanOrEqual(2);
    const q = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "slugify clamp hello export", maxFiles: 8 });
    expect(q.files.length).toBeGreaterThan(2);
  });

  it("never exceeds maxChars and flags truncation", () => {
    for (const maxChars of [0, 5, 20, 100, 400, 800, 1500]) {
      const p = buildContextPack({ repo: repoCfg(), source: refSrc(), query: INTENT_TEXT, maxChars });
      expect(p.text.length).toBeLessThanOrEqual(maxChars);
      // the whole pack for this tiny repo is ~1000 chars, so 1500 fits untruncated
      expect(p.truncated).toBe(maxChars < 1000);
      if (p.truncated && maxChars >= 100) expect(p.text).toContain("[truncated]");
    }
    const big = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "slugify", maxChars: 100_000 });
    expect(big.truncated).toBe(false);
    expect(big.text).not.toContain("[truncated]");
  });

  it("is deterministic", () => {
    const o: ContextPackOptions = { repo: repoCfg(), source: refSrc(), query: INTENT_TEXT, extraTerms: ["clamp"], pinnedFiles: ["src/util.js"] };
    const a = buildContextPack(o);
    const b = buildContextPack(o);
    expect(a.text).toBe(b.text);
    expect(a).toEqual(b);
  });

  it("redacts secret-looking lines, including private key blocks", () => {
    const p = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "slugify", pinnedFiles: ["src/config.js", "src/keyblock.js"] });
    expect(p.files).toContain("src/config.js");
    expect(p.text).not.toContain("abcd1234efgh5678zzzz");
    expect(p.text).toContain("[redacted]");
    expect(p.text).toContain('export const name = "x";');
    expect(p.text).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    expect(p.text).not.toContain("PRIVATE KEY");
  });

  it("never includes .env, keys, lockfiles, vendored, build output, binaries or huge files", () => {
    const pins = [".env", "deploy.pem", "package-lock.json", "node_modules/dep/index.js", "dist/out.js", "assets/blob.dat", "src/huge.js"];
    for (const source of [refSrc(), dirSrc()]) {
      const p = buildContextPack({ repo: repoCfg(), source, query: "slugify secret lockfile-marker vendored-marker", pinnedFiles: pins, maxChars: 100_000 });
      for (const bad of pins) expect(p.files).not.toContain(bad);
      for (const m of ["topsecretvalue", "pemmarker", "lockfile-marker", "vendored-marker", "dist-marker", "binary-marker", "huge-marker"]) {
        expect(p.text).not.toContain(m);
      }
      const map = p.text.slice(p.text.indexOf("## Repo map"), p.text.indexOf("## Relevant files"));
      expect(map).not.toContain(".env");
      expect(map).not.toContain("package-lock.json");
      expect(map).not.toContain("node_modules");
      expect(map).not.toContain("dist");
      expect(map).toContain("slug.js");
    }
  });

  it("ref source and dir source give the same result", () => {
    const base = { repo: repoCfg(), query: INTENT_TEXT, extraTerms: ["clamp"], pinnedFiles: ["src/greet.js"] };
    const a = buildContextPack({ ...base, source: refSrc() });
    const b = buildContextPack({ ...base, source: dirSrc() });
    expect(a.files).toEqual(b.files);
    expect(a.text).toBe(b.text);
  });

  it("reads the committed ref, not the dirty working tree", () => {
    const abs = path.join(client, "src/greet.js");
    const orig = fs.readFileSync(abs, "utf8");
    try {
      fs.writeFileSync(abs, `export const greet = "DIRTY-MARKER";\n`);
      const p = buildContextPack({ repo: repoCfg(), source: refSrc(), query: "greet", pinnedFiles: ["src/greet.js"] });
      expect(p.text).not.toContain("DIRTY-MARKER");
      expect(p.text).toContain('"hello " + n');
      const d = buildContextPack({ repo: repoCfg(), source: dirSrc(), query: "greet", pinnedFiles: ["src/greet.js"] });
      expect(d.text).toContain("DIRTY-MARKER");
    } finally {
      fs.writeFileSync(abs, orig);
    }
  });

  it("does not write anything to the client repo", () => {
    const before = git(client, ["status", "--porcelain=v1", "-uall"]);
    buildContextPack({ repo: repoCfg(), source: refSrc(), query: "slugify" });
    buildContextPack({ repo: repoCfg(), source: dirSrc(), query: "slugify" });
    expect(git(client, ["status", "--porcelain=v1", "-uall"])).toBe(before);
  });

  it("clips big files to ~160 lines / ~4000 chars around the first hit", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "factory-ctx-dir-"));
    try {
      fs.mkdirSync(path.join(d, "src"));
      const lines = Array.from({ length: 1000 }, (_, i) => (i === 700 ? "const NEEDLEMARK = 1;" : `// line ${i + 1} filler`));
      fs.writeFileSync(path.join(d, "src/big.js"), lines.join("\n") + "\n");
      const p = buildContextPack({ repo: repoCfg(), source: { kind: "dir", dir: d }, query: "needlemark" });
      expect(p.files).toEqual(["src/big.js"]);
      expect(p.text).toContain("NEEDLEMARK");
      expect(p.text).toContain("701: const NEEDLEMARK");
      const block = p.text.slice(p.text.indexOf("### src/big.js"));
      expect(block.length).toBeLessThan(5500);
      expect((block.match(/\n\s*\d+: /g) ?? []).length).toBeLessThanOrEqual(160);
      expect(block).not.toContain("1000: ");
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("keeps the repo map compact (<=120 lines) and marks matching paths", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "factory-ctx-dir-"));
    try {
      for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) {
        const dir = path.join(d, "pkg", `mod${String(i).padStart(2, "0")}`, `sub${j}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `file${j}.js`), "x\n");
      }
      fs.mkdirSync(path.join(d, "pkg/mod07/sub3"), { recursive: true });
      fs.writeFileSync(path.join(d, "pkg/mod07/sub3/billing.js"), "x\n");
      const p = buildContextPack({ repo: repoCfg(), source: { kind: "dir", dir: d }, query: "billing", maxChars: 100_000 });
      const map = p.text.slice(p.text.indexOf("## Repo map"), p.text.indexOf("## Relevant files") === -1 ? undefined : p.text.indexOf("## Relevant files"));
      expect(map.split("\n").length).toBeLessThanOrEqual(125);
      expect(map).toMatch(/billing\.js \*/);
      expect(p.files).toEqual(["pkg/mod07/sub3/billing.js"]);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("does not throw on an empty repo, a missing ref or a missing dir", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "factory-ctx-empty-"));
    try {
      git(empty, ["init", "-q", "-b", "main"]);
      const a = buildContextPack({ repo: repoCfg(), source: { kind: "ref", repoDir: empty, ref: "HEAD" }, query: "slugify", pinnedFiles: ["x.js"] });
      expect(a.text).toContain("## Conventions");
      expect(a.files).toEqual([]);
      const b = buildContextPack({ repo: repoCfg(), source: { kind: "ref", repoDir: client, ref: "no-such-ref" }, query: "slugify" });
      expect(b.text).toContain("## Conventions");
      expect(b.files).toEqual([]);
      const c = buildContextPack({ repo: repoCfg(), source: { kind: "ref", repoDir: path.join(empty, "nope"), ref: "main" }, query: "slugify" });
      expect(c.text).toContain("## Conventions");
      const d = buildContextPack({ repo: repoCfg(), source: { kind: "dir", dir: path.join(empty, "nope") }, query: "slugify" });
      expect(d.text).toContain("## Conventions");
      const e = buildContextPack({ repo: repoCfg(), source: { kind: "dir", dir: empty }, query: "" });
      expect(e.files).toEqual([]);
      const f = buildContextPack({ repo: repoCfg(), source: { kind: "ref", repoDir: client, ref: "--output=evil" }, query: "slugify" });
      expect(f.files).toEqual([]);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("densestWindowStart / codeOnly (run wo_eb63: the link at line 218 was cut off; design docs filled the pack)", () => {
  it("centres on the densest cluster of hits, not the first hit", async () => {
    const { densestWindowStart } = await import("../src/pipeline/context.ts");
    const lines = Array.from({ length: 400 }, (_, i) => (i === 2 ? "import { Dashboard } from './x'" : i >= 210 && i <= 220 ? "recent bills link to all bills" : "filler"));
    const start = densestWindowStart(lines, ["bills", "recent", "link"], 160);
    expect(start).toBeLessThanOrEqual(210);
    expect(start + 160).toBeGreaterThan(220);
  });

  it("codeOnly never ranks prose in (pinned files still come in)", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "factory-ctx-dir-"));
    try {
      fs.mkdirSync(path.join(d, "src"));
      fs.mkdirSync(path.join(d, "docs"));
      fs.writeFileSync(path.join(d, "docs/bills-design.md"), "all bills all bills all bills report\n");
      fs.writeFileSync(path.join(d, "src/bills.ts"), "export const allBills = 1; // bills\n");
      const p = buildContextPack({ repo: repoCfg(), source: { kind: "dir", dir: d }, query: "all bills report", codeOnly: true });
      expect(p.files).toEqual(["src/bills.ts"]);
      const pinned = buildContextPack({ repo: repoCfg(), source: { kind: "dir", dir: d }, query: "all bills report", codeOnly: true, pinnedFiles: ["docs/bills-design.md"] });
      expect(pinned.files).toContain("docs/bills-design.md");
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
