import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyRed, type RedClass } from "../src/gates/red.ts";

/**
 * Red classifier vs the SECOND batch of real captured output (PLAN-PHASE2 M10, K6), `test/fixtures/red-heldout/**`.
 * The batch was written blind (the authors never saw the classifier; labels come from how each failing project was built) and scored
 * ONCE before any change: python 86/94 = 91.5%, node 127/148 = 85.8%. The classifier was then tuned against it, so from here on it is a
 * regression set, NOT an estimate for unseen output (that needs a third batch). Files: scripts/red-capture/{python,node}-heldout2.mjs.
 * Line 1 of a fixture is `# exit: <code>`; the class is in the file name (`<name>.<label>.txt`).
 */
const ROOT = path.join(import.meta.dirname, "fixtures", "red-heldout");

/**
 * Fixtures where the classifier and the blind label still disagree. Each is kept on purpose; none is "fixed" by weakening a rule.
 * label -> why the classifier answer stands.
 */
const KNOWN_DISAGREEMENTS: Record<string, string> = {
  "python/unittest/addcleanup-raises.infra.txt": "an addCleanup failure prints like a test-body exception (no `doCleanups` frame on 3.11): indistinguishable from `unknown`",
  "node/node-test/a-t-assert-snapshot-missing.assertion.txt": "ERR_INVALID_STATE 'cannot read snapshot file' is a harness state error, not a compared expectation: `unknown` is the safer answer",
  "node/node-test/f-unhandled-rejection-after-pass.infra.txt": "node:test reports the escaped rejection as an ordinary failed test (TypeError in the body): no evidence it was outside the test",
  "node/node-test/u-tap-typeerror-body.unknown.txt": "`x.method is not a function` is the documented 'missing symbol at call time' = assertion policy (gates.test.ts); cannot tell a local object from the module under test",
  "node/npm/a-test-unit-node-test-script.assertion.txt": "label looks wrong: `node --test test/unit` was given a directory, so no test ran (module-not-found)",
  "node/tsc/i-ts-extension-import-not-allowed.import.txt": "TS5097 is a tsconfig option problem (allowImportingTsExtensions): infra is defensible; label was marked unsure by its author",
  "node/vitest/f-setup-file-imports-missing-module.infra.txt": "a setupFile's missing import looks identical to a test file's missing import in vitest output",
  "node/vitest/s-invalid-json-import.syntax.txt": "an invalid .json file imported by a test: the suite failed to load, so `import`; label was marked as a deliberate probe by its author",
};

interface Fixture {
  key: string;
  label: RedClass;
  exit: number | null;
  text: string;
}

function load(stack: "python" | "node"): Fixture[] {
  const out: Fixture[] = [];
  for (const runner of fs.readdirSync(path.join(ROOT, stack)).sort()) {
    const dir = path.join(ROOT, stack, runner);
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".txt")).sort()) {
      const m = /\.([a-z]+)\.txt$/.exec(file);
      expect(m, `${stack}/${runner}/${file}: name must end in .<label>.txt`).not.toBeNull();
      const raw = fs.readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n");
      const nl = raw.indexOf("\n");
      const head = /^# exit: (-?\d+|null)$/.exec(raw.slice(0, nl));
      expect(head, `${stack}/${runner}/${file}: first line must be "# exit: <code>"`).not.toBeNull();
      out.push({ key: `${stack}/${runner}/${file}`, label: m![1] as RedClass, exit: head![1] === "null" ? null : Number(head![1]), text: raw.slice(nl + 1) });
    }
  }
  return out;
}

for (const stack of ["python", "node"] as const) {
  describe(`red classifier on the blind held-out batch 2 (${stack})`, () => {
    const fixtures = load(stack);

    it("has a sizeable batch covering every class", () => {
      expect(fixtures.length).toBeGreaterThanOrEqual(90);
      for (const label of ["assertion", "import", "syntax", "infra", "unknown"]) expect(fixtures.some((f) => f.label === label), label).toBe(true);
    });

    it("every pinned disagreement still disagrees (stale pins must be removed)", () => {
      for (const key of Object.keys(KNOWN_DISAGREEMENTS).filter((k) => k.startsWith(`${stack}/`))) {
        const f = fixtures.find((x) => x.key === key);
        expect(f, `${key} is pinned but no such fixture`).toBeDefined();
        expect(classifyRed(f!.text, f!.exit), `${key} now agrees with its label: drop it from KNOWN_DISAGREEMENTS`).not.toBe(f!.label);
      }
    });

    it("agrees with the blind labels everywhere except the pinned fixtures", () => {
      const wrong = fixtures.filter((f) => classifyRed(f.text, f.exit) !== f.label && !(f.key in KNOWN_DISAGREEMENTS));
      expect(wrong.map((f) => `${f.key} -> ${classifyRed(f.text, f.exit)}`)).toEqual([]);
    });

    it("overall agreement is at least 95% (counting the pinned disagreements as misses)", () => {
      const wrong = fixtures.filter((f) => classifyRed(f.text, f.exit) !== f.label);
      const pct = (100 * (fixtures.length - wrong.length)) / fixtures.length;
      console.log(`[red-heldout2] ${stack}: ${fixtures.length - wrong.length}/${fixtures.length} agree (${pct.toFixed(1)}%)`);
      expect(pct).toBeGreaterThanOrEqual(95);
    });
  });
}
