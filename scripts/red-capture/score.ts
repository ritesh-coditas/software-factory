// Score the red classifier against a fixture tree (<root>/<runner>/<name>.<label>.txt, line 1 `# exit: <code>`).
//   npx tsx scripts/red-capture/score.ts test/fixtures/red-heldout/python [--list]
import fs from "node:fs";
import path from "node:path";
import { classifyRed, explainRed } from "../../src/gates/red.ts";

const root = process.argv[2];
if (!root) throw new Error("usage: score.ts <fixture root> [--list]");
const list = process.argv.includes("--list");
let total = 0;
let ok = 0;
for (const runner of fs.readdirSync(root).sort()) {
  const dir = path.join(root, runner);
  if (!fs.statSync(dir).isDirectory()) continue;
  let n = 0;
  let good = 0;
  const wrong: string[] = [];
  const perLabel: Record<string, [number, number]> = {};
  for (const f of fs.readdirSync(dir).sort()) {
    const m = /\.([a-z]+)\.txt$/.exec(f);
    if (!m) continue;
    const raw = fs.readFileSync(path.join(dir, f), "utf8").replace(/\r\n/g, "\n");
    const nl = raw.indexOf("\n");
    const head = /^# exit: (-?\d+|null)$/.exec(raw.slice(0, nl));
    if (!head) throw new Error(`${runner}/${f}: bad first line`);
    const exit = head[1] === "null" ? null : Number(head[1]);
    const text = raw.slice(nl + 1);
    const got = classifyRed(text, exit);
    n++;
    const pl = (perLabel[m[1]!] ??= [0, 0]);
    pl[1]++;
    if (got === m[1]) {
      good++;
      pl[0]++;
    } else wrong.push(`${f}  ->  ${got}  [${explainRed(text, exit).evidence.slice(0, 2).join(" | ").slice(0, 160)}]`);
  }
  total += n;
  ok += good;
  console.log(`${runner}: ${good}/${n} (${((100 * good) / n).toFixed(1)}%)  per label: ${Object.entries(perLabel).map(([k, v]) => `${k} ${v[0]}/${v[1]}`).join(", ")}`);
  if (list || wrong.length) for (const w of wrong) console.log(`   MISS ${w}`);
}
console.log(`TOTAL ${ok}/${total} (${((100 * ok) / total).toFixed(1)}%)`);
