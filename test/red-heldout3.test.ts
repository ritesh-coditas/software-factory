import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyRed, type RedClass } from "../src/gates/red.ts";

/**
 * Third blind batch (`test/fixtures/red-heldout3/**`, PLAN-PHASE2 M10, K6): the ONLY estimate of the classifier on genuinely unseen output.
 * Captured blind (authors never saw the classifier) and scored once, before any classifier change: python 67/76 = 88.2%, node 55/76 = 72.4%.
 * Both are BELOW the 95% target and below the K6 line (< 90%: replace regex classification with structured reporters, PLAN-PHASE2 §9).
 *
 * This test is a floor, not a goal: it only stops the numbers from silently getting worse. DO NOT tune the classifier against this batch
 * (that turns it into a regression set like red-heldout and the estimate is lost); capture a fourth batch for the next measurement.
 * Raise the floors only after a change that is justified WITHOUT looking at these fixtures.
 */
const ROOT = path.join(import.meta.dirname, "fixtures", "red-heldout3");
const FLOOR = { python: 88, node: 72 } as const;

function load(stack: "python" | "node") {
  const out: { key: string; label: RedClass; exit: number | null; text: string }[] = [];
  for (const runner of fs.readdirSync(path.join(ROOT, stack)).sort()) {
    const dir = path.join(ROOT, stack, runner);
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".txt")).sort()) {
      const m = /\.([a-z]+)\.txt$/.exec(file);
      const raw = fs.readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n");
      const nl = raw.indexOf("\n");
      const head = /^# exit: (-?\d+|null)$/.exec(raw.slice(0, nl));
      expect(m && head, `${stack}/${runner}/${file}: bad name or first line`).toBeTruthy();
      out.push({ key: `${stack}/${runner}/${file}`, label: m![1] as RedClass, exit: head![1] === "null" ? null : Number(head![1]), text: raw.slice(nl + 1) });
    }
  }
  return out;
}

for (const stack of ["python", "node"] as const) {
  describe(`red classifier on the blind held-out batch 3 (${stack}), unseen-output estimate`, () => {
    const fixtures = load(stack);
    it("has a sizeable batch", () => expect(fixtures.length).toBeGreaterThanOrEqual(70));
    it(`does not fall below the measured floor (${FLOOR[stack]}%)`, () => {
      const wrong = fixtures.filter((f) => classifyRed(f.text, f.exit) !== f.label);
      const pct = (100 * (fixtures.length - wrong.length)) / fixtures.length;
      console.log(`[red-heldout3] ${stack}: ${fixtures.length - wrong.length}/${fixtures.length} agree (${pct.toFixed(1)}%)`);
      expect(pct).toBeGreaterThanOrEqual(FLOOR[stack]);
    });
  });
}
