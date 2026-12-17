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

/** Every failure that keeps the case from acceptance; empty means it passes. */
export function compare(
  baseline: Outcome,
  candidate: Outcome,
  differences: Difference[],
  deliveries: Delivery[],
  receivers: string[],
): string[] {
  const failures: string[] = [];
  const declared = new Map<string, Difference>(
    differences.map((d) => [`${d.dimension}:${d.id}`, d]),
  );
  const seen = new Set<string>();
  for (const dimension of DIMENSIONS) {
    for (const id of differing(dimension, baseline, candidate, failures)) {
      const key = `${dimension}:${id}`;
      if (declared.has(key)) seen.add(key);
      else failures.push(`unexplained difference in ${key}`);
    }
  }
  for (const key of declared.keys())
    if (!seen.has(key))
      failures.push(`expected difference ${key} did not occur`);
  const counts = new Map<string, number>();
  for (const delivery of deliveries) {
    counts.set(delivery.effect, (counts.get(delivery.effect) ?? 0) + 1);
    if (
      !delivery.receiver.startsWith(SANDBOX_PREFIX) ||
      !receivers.includes(delivery.receiver)
    )
      failures.push(
        `production effect attempted: ${delivery.effect} to ${delivery.receiver || "(no receiver)"}`,
      );
  }
  for (const [effect, count] of counts)
    if (count > 1)
      failures.push(`duplicate sandbox effect ${effect} (${count}×)`);
  return failures;
}
