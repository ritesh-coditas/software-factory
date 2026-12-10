import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EvalCaseSchema, type EvalCase } from "../src/eval/cases.ts";
import { renderScreenSheet, screenCase } from "../src/eval/review.ts";
import { buildRepo } from "./eval-fixture.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory screen "));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const base = { "package.json": '{"name":"x","type":"module"}\n', "src/slug.js": "export function slug(s) { return s.toLowerCase(); }\n" };
const testFor = (name: string) => `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { ${name} } from "../src/slug.js";\ntest("works", () => assert.equal(${name}("A b"), "a-b"));\n`;

function mk(id: string, ticket: string, name: string): EvalCase {
  const dir = path.join(tmp, id);
  const [baseSha, fixSha] = buildRepo(dir, [
    { msg: "init", files: base },
    { msg: "fix", files: { "src/slug.js": `export function slug(s) { return s.toLowerCase().replace(/ /g, "-"); }\nexport const ${name} = slug;\n`, "test/slug.test.js": testFor(name) } },
  ]) as [string, string];
  return EvalCaseSchema.parse({
    id,
    repoName: id,
    repoPath: dir,
    baseSha,
    fixSha,
    subject: "fix slug",
    ticket,
    srcFiles: ["src/slug.js"],
    srcLines: 2,
    hiddenTests: [{ path: "test/slug.test.js", status: "A" }],
    runnableTests: ["test/slug.test.js"],
    testCmd: "node --test {files}",
    whitelist: ["src/**"],
    protectedFiles: [],
    validation: { baseFailed: true, fixPassed: true, baseTail: "" },
    collectedAt: "2026-12-10T00:00:00Z",
  });
}

describe("case sufficiency screen", () => {
  it("flags a case whose tests call names the ticket and the base code never mention; accepts one that states them", () => {
    const hidden = mk("hidden", "Spaces in slugs should become dashes when converting titles.", "convertTitleToDashedSlug");
    const stated = mk("stated", "Add convertTitleToDashedSlug so spaces in slugs become dashes.", "convertTitleToDashedSlug");
    const a = screenCase(hidden);
    expect(a.verdict).toBe("review");
    expect(a.unstatedNames).toContain("convertTitleToDashedSlug");
    const b = screenCase(stated);
    expect(b).toMatchObject({ verdict: "ok", unstatedNames: [] });
    const sheet = renderScreenSheet([hidden, stated], [a, b]);
    expect(sheet).toMatch(/\| hidden \| review \|/);
    expect(sheet).toMatch(/\| stated \| ok \|/);
    expect(sheet).toMatch(/Summary: 1 ok, 1 need review, of 2/);
    expect(sheet).toMatch(/## hidden/);
  });
});
