import { isWeightedLane, type Lane } from "./lanes.ts";

/** One start as the counters read it, in claim order. */
export interface WeekCharge {
  claimId: string;
  lane: Lane | "unallocated";
  /** The repository-level allocation owner as its reference key (`level:scope:id`), for the in-lane objective counters. */
  objective: string | null;
  /** The peripheral lane's share when the start was charged. */
  peripheralShare: number;
  atMs: number;
}

/** A completed week's row, written once by the first tick of the next week. */
export interface WeekRow {
  week: string;
  n: number;
  p: number;
  d0: number;
  f: number;
  nextDebt: number;
  /** Why the debt is what it is, when there was nothing to derive it from. */
  reason: string | null;
}

/** Whether a charge counts toward `N`: a weighted lane's start. */
export function isWeighted(charge: WeekCharge): boolean {
  return isWeightedLane(charge.lane);
}

/** A completed week's row from its charges and its opening debt. */
export function closeWeek(
  week: string,
  charges: readonly WeekCharge[],
  d0: number,
  d0Reason: string | null = null,
): WeekRow {
  const weighted = charges.filter(isWeighted);
  const n = weighted.length;
  const p = weighted.filter((c) => c.lane === "peripheral").length;
  const f = weighted.reduce((sum, c) => sum + c.peripheralShare, 0);
  const nextDebt = clean(Math.max(0, f - Math.max(0, p - d0)));
  return {
    week,
    n,
    p,
    d0,
    f: clean(f),
    nextDebt,
    reason:
      n === 0
        ? d0Reason === null
          ? "no weighted starts were charged that week"
          : d0Reason
        : null,
  };
}

/** Drop floating-point noise below a millionth of a start. */
export function clean(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
