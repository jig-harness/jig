/** Surface a stopped drive's kept CI-hold reason and release command in `drive-status.ts`. */
import { readLock } from "../lock-listing.ts";
import { type StopCiHold, stopCiHold } from "../state/events.ts";
import { readStateSnapshot } from "../state/snapshot.ts";
import { peekResolvedStateDir } from "../state/store.ts";
import type { StatusReport } from "./status-report.ts";

/** The verdict's optional fields: present only when the read produced them. */
export function optionalVerdictFields(
  report: StatusReport,
  rateLimit: { until: string; reason: string } | null,
  ciHoldKept: StopCiHold | null = null,
) {
  return {
    ...(report.failure === undefined ? {} : { failure: report.failure }),
    ...(rateLimit === null ? {} : { rateLimit }),
    ...(ciHoldKept === null ? {} : { ciHoldKept }),
  };
}

/** The advisory fields of a report that reads none of them. */
export function unreadAdvisory<Drift>(drift: Drift | null) {
  return {
    drift,
    reflectionDue: null,
    escalationDue: null,
    escalationInvariant: null,
    fleetHealth: null,
  };
}

/**
 * The kept CI-hold record of a stopped drive for `pr`, when its durable state
 * still holds an unreleased `ciHold` and no live driver owns the PR.
 */
export async function readKeptCiHoldStatus(
  pr: string,
  state?: string,
): Promise<StopCiHold | null> {
  if (state === "PR_NOT_OPEN" || process.env.DRIVE_PR_TARGET !== undefined)
    return null;
  const stateDir = await peekResolvedStateDir();
  if (stateDir === null) return null;
  if (readLock(stateDir, "pr", pr).state === "live") return null;
  const snapshot = readStateSnapshot(stateDir, pr);
  if (!snapshot.ok) return null;
  const hold = snapshot.state.ciHold;
  if (hold === null || hold.phase === "released") return null;
  return stopCiHold(snapshot.state.events);
}
