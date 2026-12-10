import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyRed, type RedClass } from "../src/gates/red.ts";

/**
 * Red classifier vs REAL captured pytest/unittest output (PLAN-PHASE2 M10, K6).
 * Fixtures are produced by `node scripts/red-capture/python.mjs`; the class in the file name (`<name>.<class>.txt`) is the human label
 * decided from how the failing project was built. Line 1 of a fixture is `# exit: <code>` (`null` = killed by the timeout).
 */
const ROOT = path.join(import.meta.dirname, "fixtures", "red", "python");
const RUNNERS = ["pytest", "unittest"] as const;
const LABELS = new Set<string>(["assertion", "import", "syntax", "infra", "unknown"]);

interface Fixture {
  runner: string;
  file: string;
  label: RedClass;
  exit: number | null;
  text: string;
}

function load(runner: string): Fixture[] {
  const dir = path.join(ROOT, runner);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".txt"))
    .sort()
    .map((file) => {
      const m = /\.([a-z]+)\.txt$/.exec(file);
      expect(m && LABELS.has(m[1]!), `${runner}/${file}: file name must end in .<label>.txt`).toBe(true);
      const raw = fs.readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n");
      const nl = raw.indexOf("\n");
      const head = /^# exit: (-?\d+|null)$/.exec(raw.slice(0, nl));
      expect(head, `${runner}/${file}: first line must be "# exit: <code>"`).not.toBeNull();
      return { runner, file, label: m![1] as RedClass, exit: head![1] === "null" ? null : Number(head![1]), text: raw.slice(nl + 1) };
    });
}

for (const runner of RUNNERS) {
  describe(`red classifier on captured ${runner} output`, () => {
    const fixtures = load(runner);

    it("has at least 40 captured failures", () => {
      expect(fixtures.length).toBeGreaterThanOrEqual(40);
    });

    it("covers every class", () => {
      for (const label of ["assertion", "import", "syntax", "infra"]) expect(fixtures.some((f) => f.label === label), label).toBe(true);
    });

    it.each(fixtures.map((f) => [f.file, f] as const))("%s", (_name, f) => {
      expect(classifyRed(f.text, f.exit)).toBe(f.label);
    });

    it("agrees with the human labels on at least 95% of the fixtures", () => {
      const wrong = fixtures.filter((f) => classifyRed(f.text, f.exit) !== f.label);
      const pct = (100 * (fixtures.length - wrong.length)) / fixtures.length;
      console.log(`[red-python] ${runner}: ${fixtures.length - wrong.length}/${fixtures.length} agree (${pct.toFixed(1)}%)${wrong.length ? `; disagree: ${wrong.map((f) => `${f.file} -> ${classifyRed(f.text, f.exit)}`).join(", ")}` : ""}`);
      expect(pct).toBeGreaterThanOrEqual(95);
    });
  });
}

describe("cross-runner guarantees", () => {
  it("an assertion failure is never classified as anything else just because the source mentions ImportError", () => {
    for (const f of RUNNERS.flatMap(load).filter((x) => /source-mentions|stdout-mentions/.test(x.file))) expect(classifyRed(f.text, f.exit), f.file).toBe("assertion");
  });
  it("exit 0 is not red", () => {
    expect(classifyRed("1 passed in 0.01s", 0)).toBe("not_red");
  });
});
