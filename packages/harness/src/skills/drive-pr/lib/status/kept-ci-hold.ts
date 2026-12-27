/** Surface a stopped drive's kept CI-hold reason and release command in `drive-status.ts`. */
import { readLock } from "../lock-listing.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { stopCiHold } from "../state/events.ts";
import { releaseHoldCommand } from "../state/stop-ci-hold-record.ts";
import { readStateSnapshot } from "../state/snapshot.ts";
import { peekResolvedStateDir } from "../state/store.ts";
import { readStaleHolds } from "./held-evidence.ts";
import type { StatusReport } from "./status-report.ts";
import { NO_GROWTH_FIELDS } from "./growth-status.ts";

/** Why a stopped drive kept its CI hold, and the guarded command that releases it. */
export interface KeptCiHoldStatus {
  reason: string;
  command: string;
}

/**
 * The verdict's optional fields: present only when the read produced them.
 * `staleHolds` is always present, `null` until the held batch is measured.
 */
export async function optionalVerdictFields(
  pr: string,
  report: StatusReport,
  rateLimit: { until: string; reason: string } | null,
  ciHoldKept: KeptCiHoldStatus | null = null,
) {
  return {
    // The summary-held fields also record whether evaluation read held state.
    staleHolds:
      report.summaryHeldKeys === null ? null : await readStaleHolds(pr),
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
    growthFields: NO_GROWTH_FIELDS,
  };
}

/**
 * The kept CI-hold record of a stopped drive for `pr`, when its durable state
 * still holds an unreleased `ciHold` and no live driver owns the PR. Advisory:
 * a state directory that cannot be read yields `null`, never a lost verdict.
 */
export async function readKeptCiHoldStatus(
  pr: string,
  state?: string,
): Promise<KeptCiHoldStatus | null> {
  if (state === "PR_NOT_OPEN" || process.env.DRIVE_PR_TARGET !== undefined)
    return null;
  try {
    return await readKeptCiHold(pr);
  } catch (error) {
    swallow(error, "the kept CI hold could not be read");
    return null;
  }
}

async function readKeptCiHold(pr: string): Promise<KeptCiHoldStatus | null> {
  const stateDir = await peekResolvedStateDir();
  if (stateDir === null) return null;
  if (readLock(stateDir, "pr", pr).state === "live") return null;
  const snapshot = readStateSnapshot(stateDir, pr);
  if (!snapshot.ok) return null;
  const hold = snapshot.state.ciHold;
  if (hold === null || hold.phase === "released") return null;
  const kept = stopCiHold(snapshot.state.events);
  return kept === null
    ? null
    : { reason: kept.reason, command: releaseHoldCommand(pr, kept) };
}
