/** Read hold currency in the drive's local review-round coordinate. */
import { readDriveStateSnapshot, runDriveState } from "../state/client.ts";
import { asCommentRecord } from "./thread-evidence.ts";

export interface HeldEvidence {
  byKey: Map<string, Record<string, unknown>>;
  reviewRound: number | null;
}

/** A thread hold whose recorded `round` is not the round `claim-held` checks against. */
export interface StaleHold {
  key: string;
  kind: "thread";
  /** The round recorded on the hold; `-1` for an unconfirmed hold. */
  round: number;
  /** The current round `claim-held` checks the hold against. */
  currentRound: number;
}

export async function readHeldEvidence(
  script: string,
  pr: string,
  timeoutSec: number,
  reviewedHead: string,
): Promise<HeldEvidence> {
  const result: HeldEvidence = { byKey: new Map(), reviewRound: null };
  const snap = await readDriveStateSnapshot(pr, {
    head: reviewedHead,
    stderr: "inherit",
    scriptPath: script,
  });
  if (snap !== null) {
    if (snap.ok) {
      return {
        byKey: heldRecordsByKey(snap.state.held),
        reviewRound: snap.prospectiveRound,
      };
    }
  } else {
    const response = await runDriveState(["get", pr], {
      stderr: "inherit",
      timeoutSec,
      scriptPath: script,
    });
    if (response.code === 0) {
      try {
        const prospective = await runDriveState(
          ["prospective-round", pr, "--head", reviewedHead],
          { stderr: "inherit", timeoutSec, scriptPath: script },
        );
        const evidence = heldEvidenceFromState(
          JSON.parse(response.stdout),
          prospective,
        );
        if (evidence !== null) return evidence;
      } catch {
        /* An unreadable advisory input counts paths conservatively. */
      }
    }
  }
  console.error(
    `evaluate: could not read hold currency for #${pr} — proceeding without excluding held items from recurrence evidence`,
  );
  return result;
}

/** Narrow the persisted fields before deriving the current local round. */
function heldEvidenceFromState(
  value: unknown,
  prospective: { code: number; stdout: string },
): HeldEvidence | null {
  const state = asCommentRecord(value);
  if (
    state === null ||
    !Array.isArray(state.held) ||
    typeof state.rounds !== "number" ||
    !Number.isInteger(state.rounds) ||
    state.rounds < 0 ||
    typeof state.lastCountedHead !== "string" ||
    prospective.code !== 0
  )
    return null;
  const reviewRound = Number(prospective.stdout.trim());
  if (!Number.isInteger(reviewRound) || reviewRound < 0) return null;
  return { byKey: heldRecordsByKey(state.held), reviewRound };
}

function heldRecordsByKey(
  entries: unknown[],
): Map<string, Record<string, unknown>> {
  const byKey = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const record = asCommentRecord(entry);
    if (record && typeof record.key === "string" && record.key !== "")
      byKey.set(record.key, record);
  }
  return byKey;
}

export function isFindingHoldCurrent(
  evidence: HeldEvidence,
  key: string,
): boolean {
  const hold = evidence.byKey.get(key);
  return (
    hold?.kind === "finding" &&
    typeof hold.round === "number" &&
    hold.round >= 0 &&
    evidence.reviewRound !== null &&
    hold.round === evidence.reviewRound
  );
}

/**
 * The thread holds whose recorded round is not the current one — an earlier
 * round's hold, or an unconfirmed hold still at `-1`. `null` when the held
 * set or its round could not be read (not measured, not an empty list).
 * Finding holds are excluded: `claim-held --kind finding` checks `verifiedSha`
 * rather than `round`, `hold --kind finding` forbids `--unconfirmed`, and
 * undispatched finding holds are reported in `summaryHeldUndispatchedKeys`.
 */
function staleHoldsOf(evidence: HeldEvidence): StaleHold[] | null {
  if (evidence.reviewRound === null) return null;
  const currentRound = evidence.reviewRound;
  const stale: StaleHold[] = [];
  for (const [key, record] of evidence.byKey) {
    if (record.kind !== "thread") continue;
    const round = record.round;
    if (typeof round !== "number" || !Number.isInteger(round)) continue;
    if (round === currentRound) continue;
    stale.push({ key, kind: "thread", round, currentRound });
  }
  return stale.sort((a, b) => a.key.localeCompare(b.key));
}

/** The held fields `evaluate` copies into the status report. */
export interface HeldReportFields {
  staleHolds: StaleHold[] | null;
  summaryHeldKeys: string[] | null;
  summaryHeldUndispatchedKeys: string[] | null;
}

/**
 * Derive the report's held fields: the stale thread holds, which unaddressed
 * summary findings have a held disposition, and which of those holds carry no
 * `verifiedSha` push stamp.
 */
export function heldReportFields(
  evidence: HeldEvidence,
  summaryUnaddressed: readonly { fingerprint: string }[],
): HeldReportFields {
  const summaryHeldKeys =
    evidence.reviewRound === null
      ? null
      : summaryUnaddressed
          .filter(
            (finding) =>
              evidence.byKey.get(finding.fingerprint)?.kind === "finding",
          )
          .map((finding) => finding.fingerprint)
          .sort((a, b) => a.localeCompare(b));
  return {
    staleHolds: staleHoldsOf(evidence),
    summaryHeldKeys,
    summaryHeldUndispatchedKeys:
      summaryHeldKeys === null
        ? null
        : summaryHeldKeys.filter((fingerprint) => {
            const held = evidence.byKey.get(fingerprint);
            return (
              typeof held?.verifiedSha !== "string" || held.verifiedSha === ""
            );
          }),
  };
}
