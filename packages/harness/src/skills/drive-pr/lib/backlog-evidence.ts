import type { BacklogEntry } from "../../../../../../plugin/shared/review-summary/backlog.ts";

export type BacklogEvidence = "re-detected" | "carried-forward-unverified";

function wasRedetected(
  entry: BacklogEntry,
  reviewedSha: string | undefined,
): boolean {
  return (
    entry.redetection === "re-detected" &&
    entry.lastConfirmedSha !== undefined &&
    entry.lastConfirmedSha === reviewedSha
  );
}

/**
 * A re-detection only speaks for the head being evaluated when both the
 * sticky and the entry's confirmation SHA name that exact head.
 */
export function backlogEvidence(
  entry: BacklogEntry,
  reviewedSha: string | undefined,
  currentHead: string | undefined,
): BacklogEvidence {
  return wasRedetected(entry, reviewedSha) &&
    entry.lastConfirmedSha === currentHead
    ? "re-detected"
    : "carried-forward-unverified";
}

export function carriedForwardFingerprints(
  entries: readonly BacklogEntry[],
  reviewedSha: string | undefined,
): Set<string> {
  return new Set(
    entries
      .filter((entry) => !wasRedetected(entry, reviewedSha))
      .map((entry) => entry.fingerprint),
  );
}
