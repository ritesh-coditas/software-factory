import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyRed, type RedClass } from "../src/gates/red.ts";

/**
 * Red classifier vs HUMAN labels on REAL captured runner output (test/fixtures/red/node/<runner>/<name>.<label>.txt).
 * Captured once by scripts/red-capture/node.mjs (never run from tests); labels come from how each failing project was constructed.
 */
const ROOT = path.join(import.meta.dirname, "fixtures", "red", "node");
const LABELS = new Set(["assertion", "import", "syntax", "infra"]);

interface Fixture {
  runner: string;
  file: string;
  label: RedClass;
  exit: number | null;
  text: string;
}

function load(): Fixture[] {
  const out: Fixture[] = [];
  for (const runner of fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const f of fs.readdirSync(path.join(ROOT, runner.name)).filter((n) => n.endsWith(".txt")).sort()) {
      const label = f.split(".").slice(-2, -1)[0]!;
      const raw = fs.readFileSync(path.join(ROOT, runner.name, f), "utf8");
      const nl = raw.indexOf("\n");
      const m = /^# exit: (-?\d+|null)$/.exec(raw.slice(0, nl).replace(/\r$/, ""));
      if (!m) throw new Error(`${runner.name}/${f}: first line must be "# exit: <code>"`);
      out.push({ runner: runner.name, file: f, label: label as RedClass, exit: m[1] === "null" ? null : Number(m[1]), text: raw.slice(nl + 1) });
    }
  }
  return out;
}

/**
 * Fixtures where the classifier answer differs from the human label, kept honestly instead of relabelling. Each is checked below
 * (the answer must stay exactly what is recorded here, and must differ from the label). They count against the agreement percentage.
 */
const KNOWN_DISAGREEMENTS: Record<string, { got: RedClass; why: string }> = {
  // --- the output carries no evidence for the human label
  "vitest/assert-equal-json-reporter.assertion.txt": { got: "unknown", why: "--reporter=json wrote the report to a file; stdout holds only 'JSON report written to ...'" },
  "vitest/assert-equal-junit-reporter.assertion.txt": { got: "unknown", why: "--reporter=junit wrote the report to a file; stdout holds only 'JUNIT report written to ...'" },
  "node-test/h-syntax-dot-js.syntax.txt": { got: "import", why: "the dot reporter does not print the child process stderr, so the SyntaxError text is lost; only a file-level 'test failed' remains" },
  "node-test/infra-process-exit-in-test.infra.txt": { got: "import", why: "process.exit(1) inside a test leaves only a file-level 'test failed' entry, indistinguishable from a file that crashed while loading" },
  // --- my human label was arguably wrong / inconsistent; kept as labelled (not edited to fit the classifier), see test/fixtures/red/node/README.md
  // A plain Error thrown by the code under test is not an assertion failure; the existing policy test in gates.test.ts ("some other TypeError" -> unknown) agrees.
  "vitest/assert-code-under-test-throws.assertion.txt": { got: "unknown", why: "label assertion contradicts the RedClass definition and the gates.test.ts policy: a plain thrown Error is unknown" },
  "node-test/assert-code-under-test-throws.assertion.txt": { got: "unknown", why: "same as the vitest fixture of the same name" },
  "node-test/h-assert-tap-thrown-error.assertion.txt": { got: "unknown", why: "same policy, tap reporter" },
  "node-test/infra-uncaught-exception-in-timer.infra.txt": { got: "unknown", why: "an error thrown from a timer prints like any thrown error; label infra was inconsistent with the rule used for the fixtures above" },
};

/** The plan wants >= 95% (K6 trips below 90%). The recorded numbers per runner are in test/fixtures/red/node/README.md; this floor is the regression guard. */
const AGREEMENT_FLOOR = 90;

const fixtures = load();
const byRunner = new Map<string, Fixture[]>();
for (const f of fixtures) byRunner.set(f.runner, [...(byRunner.get(f.runner) ?? []), f]);

describe("red classifier on captured node-stack output", () => {
  it("every KNOWN_DISAGREEMENTS entry names an existing fixture", () => {
    const names = new Set(fixtures.map((f) => `${f.runner}/${f.file}`));
    for (const k of Object.keys(KNOWN_DISAGREEMENTS)) expect(names.has(k), k).toBe(true);
  });

  it("fixtures are well formed and cover the four wrong/right reasons per runner", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(40);
    for (const f of fixtures) {
      expect(LABELS.has(f.label), `${f.runner}/${f.file}: label must be one of ${[...LABELS].join("|")}`).toBe(true);
      expect(f.exit, `${f.runner}/${f.file}: a failure fixture has a non-zero exit`).not.toBe(0);
    }
    for (const [runner, list] of byRunner) {
      const kinds = new Set(list.map((f) => f.label));
      expect(kinds.has("assertion") || runner === "tsc", `${runner} has assertion fixtures`).toBe(true);
      expect(kinds.has("infra"), `${runner} has infra fixtures`).toBe(true);
    }
  });

  for (const [runner, list] of byRunner) {
    describe(runner, () => {
      for (const f of list) {
        const known = KNOWN_DISAGREEMENTS[`${f.runner}/${f.file}`];
        it(known ? `${f.file}: KNOWN disagreement, classifier says ${known.got} (label ${f.label})` : `${f.file} -> ${f.label}`, () => {
          expect(classifyRed(f.text, f.exit)).toBe(known ? known.got : f.label);
          if (known) expect(known.got).not.toBe(f.label);
        });
      }

      it(`agreement with the human labels is >= ${AGREEMENT_FLOOR}% (${list.length} fixtures)`, () => {
        const wrong = list.filter((f) => classifyRed(f.text, f.exit) !== f.label).map((f) => `${f.file} (got ${classifyRed(f.text, f.exit)})`);
        const pct = (100 * (list.length - wrong.length)) / list.length;
        expect(pct, `disagreements: ${wrong.join("; ")}`).toBeGreaterThanOrEqual(AGREEMENT_FLOOR);
      });

      it("held-out fixtures (h-*, captured after the detectors were tuned on the others) agree >= 85%", () => {
        const held = list.filter((f) => f.file.startsWith("h-"));
        if (held.length === 0) return;
        const wrong = held.filter((f) => classifyRed(f.text, f.exit) !== f.label).map((f) => `${f.file} (got ${classifyRed(f.text, f.exit)})`);
        expect((100 * (held.length - wrong.length)) / held.length, `disagreements: ${wrong.join("; ")}`).toBeGreaterThanOrEqual(85);
      });
    });
  }
});
