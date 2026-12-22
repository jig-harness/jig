// Scope: evidence that nobody has seen before and that cannot be a correction,
// such as a bill with a new charge ID. It can be added to a stored total even
// when the evidence behind that total is gone.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { canonicalJson } from "../records.ts";
import { boundaryKey, type BoundaryReader } from "./boundary.ts";
import type { StoredCharge } from "./charge-row.ts";
import { dayOf, horizons, monthOf } from "./periods.ts";
import {
  evidenceChanged,
  progressOf,
  settleMonth,
  store,
  trimmedOf,
} from "./publish.ts";
import { chargeSample } from "./samples.ts";
import { add, EMPTY } from "./stats.ts";
import { placed, storedTotals, type Total, totalKey } from "./totals.ts";

/** Add one fact to the stored totals of its day. The other groups of the same
 * measure only get the larger denominator. */
function addToDay(tx: Queries, startMs: number, fact: Total, nowMs: number) {
  const { kind, boundary, measure } = fact;
  const held = storedTotals(
    tx,
    "work",
    sql`resolution='day' AND start_ms=${startMs} AND binding=${boundary} AND measure=${measure}`,
  ).filter((total) => total.kind === kind);
  const groups = new Map(held.map((total) => [totalKey(total), total]));
  const [denominator = 0] = held.map(({ stats }) => stats.denominator);
  const group = groups.get(totalKey(fact)) ?? { ...fact, stats: EMPTY };
  groups.set(totalKey(fact), {
    ...group,
    stats: add(group.stats, fact.stats),
  });
  for (const total of groups.values())
    store(
      tx,
      { partition: "work", resolution: "day", startMs },
      total,
      { ...total.stats, denominator: denominator + 1 },
      nowMs,
    );
}

/** Count charges on a day that none of them was counted on before. */
export function chargesAdded(
  tx: Queries,
  boundaries: BoundaryReader,
  kind: "charge" | "merged",
  charges: readonly StoredCharge[],
  nowMs: number,
) {
  const { dayMs, monthMs } = progressOf(tx, "work");
  const { dailyMs } = horizons(nowMs);
  const places = charges.map((charge) => ({
    charge,
    atMs: charge[kind === "charge" ? "occurredAtMs" : "mergedAtMs"] ?? 0,
    boundary: boundaryKey(boundaries.ofWork(charge)),
  }));
  const isTrimmed = ({ atMs, boundary }: (typeof places)[number]) => {
    const day = dayOf(atMs);
    return (
      day < dayMs &&
      day >= dailyMs &&
      trimmedOf(tx, "work", day).has(canonicalJson([kind, boundary]))
    );
  };
  const { true: late = [], false: known = [] } = Object.groupBy(
    places,
    (place) => (isTrimmed(place) ? "true" : "false"),
  );
  evidenceChanged(tx, "work", [kind], known, nowMs);
  for (const { charge, atMs, boundary } of late) {
    const fact = placed(kind, boundary, chargeSample(kind, charge));
    addToDay(tx, dayOf(atMs), fact, nowMs);
    const month = monthOf(atMs);
    const concern = { kinds: new Set([kind]), boundaries: new Set([boundary]) };
    if (month < monthMs) settleMonth(tx, "work", month, nowMs, concern);
  }
}
