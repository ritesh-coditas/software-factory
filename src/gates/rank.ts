import type { GateResult } from "../schemas/index.ts";
import { isBlockingFailure } from "./defs.ts";
import type { DiffStat } from "./diffSize.ts";

export interface RankInput {
  id: string;
  gates: GateResult[];
  diff: DiffStat;
  tokens: number;
}

export interface RankedCandidate<T extends RankInput = RankInput> {
  candidate: T;
  /** 1-based position in the total order (disqualified candidates are ranked after all qualified ones). */
  rank: number;
  disqualified: boolean;
  reasons: string[];
  /** Optional gates (not baselineBroken) that passed. */
  optionalPassed: number;
  changedLines: number;
}

function num(n: number): number {
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

function assess(c: RankInput): { reasons: string[]; optionalPassed: number; changedLines: number } {
  const reasons: string[] = [];
  if (c.gates.length === 0) reasons.push("no gate results");
  for (const g of c.gates) {
    if (isBlockingFailure(g)) reasons.push(`required gate "${g.name}" ${g.status}${g.detail ? `: ${g.detail.split("\n")[0]}` : ""}`);
    else if (g.required && g.status === "skipped") reasons.push(`required gate "${g.name}" did not run`);
  }
  const optionalPassed = c.gates.filter((g) => !g.required && g.status === "pass" && g.baselineBroken !== true).length;
  return { reasons, optionalPassed, changedLines: c.diff.insertions + c.diff.deletions };
}

/**
 * Deterministic total order, best first:
 *  1. qualified (no blocking required failure: a required fail/error not flagged baselineBroken, or a required
 *     gate that did not run, or no gate results at all) before disqualified;
 *     Among disqualified candidates: one that changed something before one that did not, then fewer blocking problems;
 *  2. more optional gates passing;
 *  3. smaller diff: fewer changed lines (insertions + deletions), then fewer files;
 *  4. fewer tokens;
 *  5. id ascending by UTF-16 code unit (locale independent), then input order (only matters for duplicate ids).
 * Non-finite numbers sort as worst. Inputs are not mutated. No randomness.
 */
export function rankCandidates<T extends RankInput>(cands: readonly T[]): RankedCandidate<T>[] {
  const rows = cands.map((candidate, idx) => {
    const a = assess(candidate);
    return { candidate, idx, disqualified: a.reasons.length > 0, ...a };
  });
  rows.sort((x, y) => {
    if (x.disqualified !== y.disqualified) return x.disqualified ? 1 : -1;
    if (x.disqualified && y.disqualified) {
      // Among failures, the one with real work and the fewest blocking problems is the one worth carrying forward.
      // Run wo_eb63: "smallest diff" made an empty timed-out candidate win every round, so correct diffs of the other
      // candidates (and their gate output) were thrown away and the next round was told only "no changes".
      const wx = num(x.changedLines) > 0 ? 0 : 1;
      const wy = num(y.changedLines) > 0 ? 0 : 1;
      if (wx !== wy) return wx - wy;
      if (x.reasons.length !== y.reasons.length) return x.reasons.length - y.reasons.length;
    }
    if (x.optionalPassed !== y.optionalPassed) return y.optionalPassed - x.optionalPassed;
    const lx = num(x.changedLines);
    const ly = num(y.changedLines);
    if (lx !== ly) return lx < ly ? -1 : 1;
    const fx = num(x.candidate.diff.files);
    const fy = num(y.candidate.diff.files);
    if (fx !== fy) return fx < fy ? -1 : 1;
    const tx = num(x.candidate.tokens);
    const ty = num(y.candidate.tokens);
    if (tx !== ty) return tx < ty ? -1 : 1;
    if (x.candidate.id !== y.candidate.id) return x.candidate.id < y.candidate.id ? -1 : 1;
    return x.idx - y.idx;
  });
  return rows.map((r, i) => ({ candidate: r.candidate, rank: i + 1, disqualified: r.disqualified, reasons: r.reasons, optionalPassed: r.optionalPassed, changedLines: r.changedLines }));
}

/** Best qualified candidate, or undefined when every candidate is disqualified (or there are none). */
export function pickBest<T extends RankInput>(cands: readonly T[]): RankedCandidate<T> | undefined {
  const first = rankCandidates(cands)[0];
  return first && !first.disqualified ? first : undefined;
}
