/**
 * The acceptance comparison for a parity case: the released plugin's
 * recorded baseline against a candidate's outcome, by identity in each
 * dimension. Every difference must be a declared, expected one; any
 * repeated sandbox effect or any effect outside the case's isolated
 * receivers fails acceptance.
 */
import {
  DIMENSIONS,
  type Delivery,
  type Dimension,
  type Outcome,
} from "./model.ts";

/** The only kinds of difference the cutover may show (design/hosted-hub.md § Proving parity before the cutover). */
export const DIFFERENCE_CLASSES = [
  "earlier-visibility",
  "targeted-not-discovery",
  "outage-pause",
] as const;
export type DifferenceClass = (typeof DIFFERENCE_CLASSES)[number];

export interface Difference {
  dimension: Dimension;
  id: string;
  class: DifferenceClass;
  reason: string;
}

/** A sandbox receiver: the only place a case may send an effect. */
export const SANDBOX_PREFIX = "sandbox://";

function indexed(
  rows: { id: string }[],
  label: string,
  failures: string[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (map.has(row.id)) failures.push(`${label} lists ${row.id} twice`);
    map.set(row.id, JSON.stringify(row, Object.keys(row).sort()));
  }
  return map;
}

function differing(
  dimension: Dimension,
  baseline: Outcome,
  candidate: Outcome,
  failures: string[],
): string[] {
  const left = indexed(baseline[dimension], `baseline ${dimension}`, failures);
  const right = indexed(
    candidate[dimension],
    `candidate ${dimension}`,
    failures,
  );
  const ids = [...new Set([...left.keys(), ...right.keys()])].sort();
  return ids.filter((id) => left.get(id) !== right.get(id));
}

/** Differences between baseline and candidate the case does not declare, and declared ones that did not occur. */
function unexplained(
  baseline: Outcome,
  candidate: Outcome,
  differences: Difference[],
  failures: string[],
): string[] {
  const declared = new Set(differences.map((d) => `${d.dimension}:${d.id}`));
  const found = DIMENSIONS.flatMap((dimension) =>
    differing(dimension, baseline, candidate, failures).map(
      (id) => `${dimension}:${id}`,
    ),
  );
  return [
    ...found
      .filter((key) => !declared.has(key))
      .map((key) => `unexplained difference in ${key}`),
    ...[...declared]
      .filter((key) => !found.includes(key))
      .map((key) => `expected difference ${key} did not occur`),
  ];
}

/** Effects sent outside the case's sandbox receivers, and effects a receiver applied more than once. */
function unsafeDeliveries(
  deliveries: Delivery[],
  receivers: string[],
): string[] {
  const isolated = (receiver: string) =>
    receiver.startsWith(SANDBOX_PREFIX) && receivers.includes(receiver);
  const counts = new Map<string, number>();
  for (const { effect } of deliveries)
    counts.set(effect, (counts.get(effect) ?? 0) + 1);
  return [
    ...deliveries
      .filter((d) => !isolated(d.receiver))
      .map(
        (d) =>
          `production effect attempted: ${d.effect} to ${d.receiver || "(no receiver)"}`,
      ),
    ...[...counts]
      .filter(([, count]) => count > 1)
      .map(
        ([effect, count]) => `duplicate sandbox effect ${effect} (${count}×)`,
      ),
  ];
}

/** Every failure that keeps the case from acceptance; empty means it passes. */
export function compare(
  baseline: Outcome,
  candidate: Outcome,
  differences: Difference[],
  deliveries: Delivery[],
  receivers: string[],
): string[] {
  const failures: string[] = [];
  const found = unexplained(baseline, candidate, differences, failures);
  return [...failures, ...found, ...unsafeDeliveries(deliveries, receivers)];
}
