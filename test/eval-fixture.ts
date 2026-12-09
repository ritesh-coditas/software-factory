import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface Commit {
  msg: string;
  files: Record<string, string | null>; // null = delete
}

function g(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.com" },
  }).trim();
}

/** Build a real git repo with a scripted history (dependency-free node:test project). */
export function buildRepo(dir: string, commits: Commit[]): string[] {
  fs.mkdirSync(dir, { recursive: true });
  g(dir, ["init", "-q"]);
  g(dir, ["config", "core.autocrlf", "false"]);
  g(dir, ["config", "commit.gpgsign", "false"]);
  const shas: string[] = [];
  for (const c of commits) {
    for (const [f, content] of Object.entries(c.files)) {
      const p = path.join(dir, f);
      if (content === null) fs.rmSync(p, { force: true });
      else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      }
    }
    g(dir, ["add", "-A"]);
    g(dir, ["commit", "-q", "--no-verify", "-m", c.msg]);
    shas.push(g(dir, ["rev-parse", "HEAD"]));
  }
  return shas;
}

const PKG = JSON.stringify({ name: "hist", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n";

export const MATH_V1 = `export const add = (a, b) => a + b;
export function clamp(v, min, max) {
  return Math.max(max, Math.min(min, v)); // bug: wrong way round
}
`;
export const MATH_FIXED = `export const add = (a, b) => a + b;
export function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}
`;
export const SLUG_V1 = `export function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}
`;
export const SLUG_FIXED = `export function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
`;

const ADD_TEST = `import test from "node:test";
import assert from "node:assert/strict";
import { add } from "../src/math.js";
test("add", () => assert.equal(add(1, 2), 3));
`;

/**
 * History with one valid fix, one more valid fix (modifies an existing test file) and several decoys that the
 * miner must reject for specific reasons.
 */
export const HISTORY: Commit[] = [
  { msg: "init project", files: { "package.json": PKG, "src/math.js": MATH_V1, "src/slug.js": SLUG_V1, "test/math.test.js": ADD_TEST, "test/slug.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { slug } from "../src/slug.js";
test("slug basic", () => assert.equal(slug("a b"), "a-b"));
`, "README.md": "# hist\n" } },
  // decoy: feature, not fix-like
  { msg: "add multiply helper\n\nNew helper for products.", files: { "src/math.js": MATH_V1 + "export const mul = (a, b) => a * b;\n", "test/mul.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { mul } from "../src/math.js";\ntest("mul", () => assert.equal(mul(2, 3), 6));\n` } },
  // VALID #1
  {
    msg: "fix: clamp returns the wrong value when the input is below min (#34)\n\nclamp(5, 0, 3) must return 3 and clamp(-5, 0, 3) must return 0.\n\nFixes #12\nSigned-off-by: Dev <dev@example.com>",
    files: {
      "src/math.js": MATH_FIXED + "export const mul = (a, b) => a * b;\n",
      "test/clamp.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "../src/math.js";\ntest("clamp high", () => assert.equal(clamp(5, 0, 3), 3));\ntest("clamp low", () => assert.equal(clamp(-5, 0, 3), 0));\n`,
    },
  },
  // decoy: docs only
  { msg: "fix typo in readme", files: { "README.md": "# hist project\n" } },
  // VALID #2: modifies an existing test file
  {
    msg: "fix slug leaving a trailing dash for inputs ending in punctuation",
    files: {
      "src/slug.js": SLUG_FIXED,
      "test/slug.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slug } from "../src/slug.js";\ntest("slug", () => assert.equal(slug("Hello World!"), "hello-world"));\n`,
    },
  },
  // decoy: tests pass on base already
  { msg: "fix: add regression test for add", files: { "test/add2.test.js": `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.js";\ntest("add negative", () => assert.equal(add(-1, -2), -3));\n`, "src/math.js": MATH_FIXED + "export const mul = (a, b) => a * b;\n// touched\n" } },
  // decoy: manifest
  { msg: "fix: bump engines and handle node 22", files: { "package.json": PKG.replace('"private"', '"license": "MIT", "private"'), "src/slug.js": SLUG_FIXED + "// n22\n", "test/x.test.js": "import test from 'node:test';\ntest('x', () => {});\n" } },
  // decoy: message too short
  { msg: "wip", files: { "src/slug.js": SLUG_FIXED + "// wip\n", "test/y.test.js": "import test from 'node:test';\ntest('y', () => {});\n" } },
];

/** Same shape of history but the project declares vitest / pytest, to exercise command detection. */
export const VITEST_HISTORY: Commit[] = [{ msg: "init", files: { "package.json": JSON.stringify({ devDependencies: { vitest: "^1" }, scripts: { test: "vitest run" } }) } }];
export const PYTEST_HISTORY: Commit[] = [{ msg: "init", files: { "pyproject.toml": "[project]\nname='x'\n", "tests/test_a.py": "def test_a():\n    assert True\n" } }];
export const NOTEST_HISTORY: Commit[] = [{ msg: "init", files: { "main.cob": "IDENTIFICATION DIVISION.\n" } }];
