import { recaptureOwned, type Target } from "./process-witness.ts";
import type { ProcessRow } from "../../../../../../plugin/shared/process-table.ts";
import {
  liveOrUnknownTargets,
  partitionProcessTree,
  identityPrecisionUnavailable,
  trackPartitionUncertainty,
  trackUnknownDescendants,
} from "../../../../../../plugin/shared/process-uncertainty.ts";
export interface ForegroundTreeState {
  root: Target | null;
  targets: Target[];
  unknown: Set<number>;
  unresolved: boolean;
  unverifiable: boolean;
}
/** Retain ownership evidence across snapshots without adopting a reused root. */
export function trackForegroundProcessTree(
  pid: number,
  reaped: boolean,
  rows: ProcessRow[] | null,
  state: ForegroundTreeState,
): void {
  if (rows === null) {
    state.unresolved = true;
    return;
  }
  const retained = liveOrUnknownTargets(state.targets, rows);
  trackUnknownDescendants(
    retained.map((target) => ({
      pid: target.pid,
      start: rows.find((row) => row.pid === target.pid)?.start ?? "",
    })),
    rows,
    state.unknown,
  );
  const current = rows.find((row) => row.pid === pid);
  if (current?.start === "") {
    trackPartitionUncertainty(
      partitionProcessTree(pid, rows),
      rows,
      state.unknown,
    );
    state.targets = retained;
    state.unresolved = true;
    return;
  }
  const precisionUnavailable =
    current !== undefined &&
    state.root !== null &&
    identityPrecisionUnavailable(state.root.start, current.start);
  const captured = recaptureOwned(pid, state.root, reaped, rows);
  if (captured.kind === "unverifiable") state.unverifiable = true;
  if (captured.kind === "tree") {
    state.root = captured.root;
    if (current?.start === captured.root.start) {
      const partition = partitionProcessTree(pid, rows);
      trackPartitionUncertainty(partition, rows, state.unknown);
      for (const row of partition.targets)
        if (
          !retained.some(
            (target) => target.pid === row.pid && target.start === row.start,
          )
        )
          retained.push({ pid: row.pid, start: row.start });
    }
  }
  state.targets = retained;
  state.unresolved = state.unknown.size > 0 || precisionUnavailable;
}

/** A persistent, prebound supervisor is an anchor, never a termination target. */
export function trackForegroundAnchor(
  rows: ProcessRow[] | null,
  state: ForegroundTreeState,
): void {
  const anchor = state.root;
  if (!anchor?.start) {
    state.unresolved = true;
    return;
  }
  trackForegroundProcessTree(anchor.pid, false, rows, state);
  state.targets = state.targets.filter((target) => target.pid !== anchor.pid);
  // This code is executing in the anchor. Its absence from enumeration is an
  // unreadable ownership boundary, never evidence that its children are gone.
  if (
    !rows?.some((row) => row.pid === anchor.pid && row.start === anchor.start)
  )
    state.unresolved = true;
}
