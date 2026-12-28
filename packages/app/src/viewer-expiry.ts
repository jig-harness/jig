// Scope: when expiring viewer evidence next changes the dashboard.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { currentApproval, mergeDeadline } from "./merge-evidence.ts";

export function expiryDelay(
  rows: Iterable<ViewerRowUpdate>,
  grantUntil: number,
  now: number,
): number {
  let next = grantUntil;
  for (const row of rows) {
    const readiness = mergeDeadline(row);
    const approval = currentApproval(row)?.expiresAtMs;
    if (readiness !== undefined && readiness > now)
      next = Math.min(next, readiness);
    if (approval != null && approval > now) next = Math.min(next, approval);
  }
  return Math.min(2_147_483_647, Math.max(0, Math.ceil(next - now)));
}
