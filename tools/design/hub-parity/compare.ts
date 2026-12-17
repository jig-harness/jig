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

/** One row of a compared dimension, as a system reports it. */
export type Row = Record<string, string>;

/**
 * An expected difference, stated exactly: the row the baseline holds and the
 * row the candidate must hold in its place (null where the row is absent).
 */
export interface Difference {
  dimension: Dimension;
  id: string;
  class: DifferenceClass;
  reason: string;
  baseline: Row | null;
  candidate: Row | null;
}

/** A row's identity-independent form, for exact comparison. */
export function canonical(row: object | null | undefined): string {
  if (!row) return "null";
  return JSON.stringify(
    row,
    Object.keys(row).sort((a, b) => a.localeCompare(b)),
  );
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
    map.set(row.id, canonical(row));
  }
  return map;
}

interface Found {
  key: string;
  baseline: string;
  candidate: string;
}

function differing(
  dimension: Dimension,
  baseline: Outcome,
  candidate: Outcome,
  failures: string[],
): Found[] {
  const left = indexed(baseline[dimension], `baseline ${dimension}`, failures);
  const right = indexed(
    candidate[dimension],
    `candidate ${dimension}`,
    failures,
  );
  const ids = [...new Set([...left.keys(), ...right.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
  return ids
    .filter((id) => left.get(id) !== right.get(id))
    .map((id) => ({
      key: `${dimension}:${id}`,
      baseline: left.get(id) ?? "null",
      candidate: right.get(id) ?? "null",
    }));
}

/**
 * Differences the case does not declare, declared ones whose rows do not
 * match exactly, and declared ones that did not occur.
 */
function unexplained(
  baseline: Outcome,
  candidate: Outcome,
  differences: Difference[],
  failures: string[],
): string[] {
  const declared = new Map<string, Difference>();
  for (const d of differences) {
    const key = `${d.dimension}:${d.id}`;
    if (declared.has(key))
      failures.push(`difference ${key} is declared more than once`);
    else declared.set(key, d);
  }
  const found = DIMENSIONS.flatMap((dimension) =>
    differing(dimension, baseline, candidate, failures),
  );
  const mismatch = (f: Found) => {
    const d = declared.get(f.key);
    if (!d) return `unexplained difference in ${f.key}`;
    const exact =
      canonical(d.baseline) === f.baseline &&
      canonical(d.candidate) === f.candidate;
    return exact ? null : `difference in ${f.key} is not the one declared`;
  };
  const keys = new Set(found.map((f) => f.key));
  return [
    ...found.flatMap((f) => mismatch(f) ?? []),
    ...[...declared.keys()]
      .filter((key) => !keys.has(key))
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
