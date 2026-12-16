/**
 * The dispatcher's starts, read back from the outcome log at their launch
 * times, split by type into the one kind a start limit may judge (a new
 * pickup: the first launch of an item the rows show) and the kinds it must
 * never touch: a drive, a conflict repair, a follow-up, the steward, a
 * relaunch of an item already picked up, and a delegated merge. The split is
 * in the types, so the replay cannot hand the rule anything but a new pickup.
 */
import { lostCause } from "./ready.ts";
import { launchMs, type TimedRow } from "./rows.ts";

export type PreservedKind =
  | "drive"
  | "conflict repair"
  | "follow-up"
  | "steward"
  | "relaunch"
  | "merge";

export const PRESERVED_KINDS: readonly PreservedKind[] = [
  "drive",
  "conflict repair",
  "follow-up",
  "steward",
  "relaunch",
  "merge",
];

interface Start {
  ms: number;
  repo: string;
  target: string;
}

/** The first launch of an item the rows show. */
export interface NewPickup extends Start {
  kind: "new pickup";
}

/** A start the rule never holds. */
export interface Preserved extends Start {
  kind: PreservedKind;
}

export type Decision = NewPickup | Preserved;

function driveKind(row: TimedRow): PreservedKind {
  return lostCause(row.reason) === "conflict" ? "conflict repair" : "drive";
}

function preservedKind(row: TimedRow): PreservedKind | null {
  if (row.kind === "event")
    return row.event === "delegated merge intent" ? "merge" : null;
  if (row.stage === "rearm" || row.stage === "takeover") return driveKind(row);
  if (row.stage === "followup") return "follow-up";
  if (row.stage === "steward") return "steward";
  return null;
}

/** Every start in `rows`, oldest first. */
export function decisions(rows: readonly TimedRow[]): Decision[] {
  const out: Decision[] = [];
  const picked = new Set<string>();
  const starts = rows
    .map((row) => ({ row, ms: launchMs(row) }))
    .sort((a, b) => a.ms - b.ms);
  for (const { row, ms } of starts) {
    const start = { ms, repo: row.repo, target: row.target };
    if (row.kind === "ended" && row.stage === "pickup") {
      const key = `${row.repo} ${row.target}`;
      out.push({ ...start, kind: picked.has(key) ? "relaunch" : "new pickup" });
      picked.add(key);
      continue;
    }
    const kind = preservedKind(row);
    if (kind !== null) out.push({ ...start, kind });
  }
  return out;
}

/** Whether a decision is one the rule may judge. */
export function isNewPickup(decision: Decision): decision is NewPickup {
  return decision.kind === "new pickup";
}
