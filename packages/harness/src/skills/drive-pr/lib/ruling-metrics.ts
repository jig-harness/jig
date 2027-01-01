/**
 * What the ruling on severe declines costs and changes, for the loop-economy
 * report: how many severe findings the review arbiter ruled on, how many of
 * those rulings went against the answer the pass would have given, and how
 * many the calling session made in the arbiter's place. A ruling that does
 * not say what the pass would have answered is counted apart, never as one
 * that agreed.
 */
import type { ArbiterRuling } from "./state/rulings.ts";

export interface RulingMetrics {
  /** Rulings recorded on a blocker or high finding. */
  severe: number;
  againstPass: number;
  /** Rulings that name no answer of the pass. */
  passNotStated: number;
  bySession: number;
}

/** The outcomes that carry out each verdict; an `escalate` is a person's, so no answer of a pass agrees with it. */
const AGREES: Record<ArbiterRuling["verdict"], readonly string[]> = {
  "fix-now": ["accepted", "moot"],
  rejected: ["rejected"],
  "wont-fix": ["wont-fix"],
  defer: ["deferred"],
  escalate: [],
};

/** Count the rulings on the findings `severeKeys` names. */
export function computeRulingMetrics(
  rulings: readonly ArbiterRuling[],
  severeKeys: ReadonlySet<string>,
): RulingMetrics {
  const severe = rulings.filter((r) => severeKeys.has(r.key));
  const stated = severe.filter((r) => r.passAnswer !== undefined);
  return {
    severe: severe.length,
    againstPass: stated.filter(
      (r) => !AGREES[r.verdict].includes(r.passAnswer ?? ""),
    ).length,
    passNotStated: severe.length - stated.length,
    bySession: severe.filter((r) => r.ruledBy === "session").length,
  };
}

export function renderRulingMetrics(m: RulingMetrics): string {
  return m.severe === 0
    ? "  rulings    none recorded on a severe finding"
    : `  rulings    ${m.severe} on severe findings · ${m.againstPass} against the pass · ${m.passNotStated} not saying what the pass would have answered · ${m.bySession} by the session itself`;
}
