/**
 * Pure, portable builder for Merge ranking evidence (`MergeRankingEvidence`),
 * derived strictly from existing governed board, tracker, and change-area
 * catalog records with no live per-row forge or tracker calls (ADR-0021).
 *
 * Ranking suggests merge order only and grants no authority to merge.
 * Confirmed downstream dependency holds are kept distinct from serialized
 * pull-request queues (`LineReady.unblocks`) and host-local pickup holds
 * (`LineQueued.pickupHold`). High-risk line counts count each changed file
 * at most once across overlapping sensitive areas. Shared-file recheck hints
 * never claim a conflict without fresh forge evidence.
 */
import type {
  DependencyHoldRef,
  EvidenceGap,
  IssuePriority,
  MergeRankingEvidence,
  SharedFileRecheckHint,
} from "./dashboard-relay-contract.ts";
import {
  type AreaRule,
  classifyChangedFiles,
  type FileLineStat,
} from "./dashboard-work-evidence.ts";

const PRIORITY_RANK: Readonly<Record<IssuePriority, number>> = {
  urgent: 4,
  high: 3,
  medium: 2,
  low: 1,
  unset: 0,
  unknown: -1,
};

/** Normalize a tracker priority label or numeric value into the closed `IssuePriority` set. */
export function normalizeIssuePriority(
  raw: string | number | null | undefined,
): IssuePriority {
  if (raw === null || raw === undefined) return "unknown";
  if (typeof raw === "number") {
    if (raw === 1) return "urgent";
    if (raw === 2) return "high";
    if (raw === 3) return "medium";
    if (raw === 4) return "low";
    if (raw === 0) return "unset";
    return "unknown";
  }
  const token = raw
    .trim()
    .toLowerCase()
    .replace(/^priority:/, "");
  if (token === "" || token === "unset" || token === "none") return "unset";
  if (token === "urgent" || token === "p0" || token === "critical")
    return "urgent";
  if (token === "high" || token === "p1") return "high";
  if (token === "medium" || token === "normal" || token === "p2")
    return "medium";
  if (token === "low" || token === "p3" || token === "p4") return "low";
  return "unknown";
}

/** Pick the highest priority across linked issues; `"unknown"` when none are readable. */
export function highestIssuePriority(
  values: readonly (string | number | null | undefined)[],
): IssuePriority {
  let best: IssuePriority = "unknown";
  for (const value of values) {
    const normalized = normalizeIssuePriority(value);
    if (PRIORITY_RANK[normalized] > PRIORITY_RANK[best]) best = normalized;
  }
  return best;
}

/** Another ready pull request compared for shared-file recheck hints. */
export interface ReadyPeerForRecheck {
  readonly repo: string;
  readonly pr: number;
  readonly head: string;
  readonly baseBranch: string | null;
  readonly files?: readonly string[] | null;
  /** `true` only when fresh forge evidence at `head` confirms a conflict. */
  readonly conflictConfirmed?: boolean;
}

/** Inputs for `buildMergeRankingEvidence`. */
export interface MergeRankingInput {
  readonly repo: string;
  readonly pr: number;
  readonly head: string;
  readonly readySince: string;
  readonly observedAt: string | null;
  readonly baseBranch?: string | null;
  readonly baseHead?: string | null;
  readonly issuePriorities?: readonly (string | number | null | undefined)[];
  /**
   * Confirmed downstream dependency holds released by merging this PR.
   * Distinct from serialized-area `LineReady.unblocks` and host-local pickup holds.
   */
  readonly dependencyHoldsReleased?: readonly DependencyHoldRef[];
  readonly files?: readonly FileLineStat[] | null;
  readonly areaRules?: readonly AreaRule[] | null;
  readonly otherReady?: readonly ReadyPeerForRecheck[];
}

function deduplicateDependencyHolds(
  holds: readonly DependencyHoldRef[],
): DependencyHoldRef[] {
  const seen = new Set<string>();
  const out: DependencyHoldRef[] = [];
  for (const hold of holds) {
    const key = `${hold.repo.toLowerCase()}#${hold.item.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...hold });
  }
  return out.sort(
    (a, b) => a.repo.localeCompare(b.repo) || a.item.localeCompare(b.item),
  );
}

function recheckHintsFor(
  repo: string,
  pr: number,
  baseBranch: string | null,
  files: readonly FileLineStat[] | null | undefined,
  otherReady: readonly ReadyPeerForRecheck[] | undefined,
): SharedFileRecheckHint[] {
  if (
    baseBranch === null ||
    files == null ||
    files.length === 0 ||
    otherReady === undefined ||
    otherReady.length === 0
  )
    return [];
  const ownPaths = new Set(files.map((f) => f.path));
  const repoKey = repo.toLowerCase();
  const hints: SharedFileRecheckHint[] = [];
  for (const peer of otherReady) {
    if (peer.pr === pr) continue;
    if (peer.repo.toLowerCase() !== repoKey) continue;
    if (peer.baseBranch === null || peer.baseBranch !== baseBranch) continue;
    if (peer.files == null || peer.files.length === 0) continue;
    const shared = peer.files
      .filter((path) => ownPaths.has(path))
      .sort((a, b) => a.localeCompare(b));
    if (shared.length === 0) continue;
    hints.push({
      pr: peer.pr,
      head: peer.head,
      sharedFiles: [...new Set(shared)],
      // Never claim a conflict without fresh forge evidence.
      conflictConfirmed: peer.conflictConfirmed === true,
    });
  }
  return hints.sort((a, b) => a.pr - b.pr);
}

/** Build governed Merge ranking evidence for one Ready-to-merge candidate. */
export function buildMergeRankingEvidence(
  input: MergeRankingInput,
): MergeRankingEvidence {
  const obsAt = input.observedAt ?? undefined;
  const issuePriority = highestIssuePriority(input.issuePriorities ?? []);
  const classified = classifyChangedFiles(input.files, input.areaRules, obsAt);
  const gaps: EvidenceGap[] = [...classified.gaps];

  if (issuePriority === "unknown") {
    gaps.push({
      kind: "priority-unread",
      round: null,
      reason: "linked issue priority was not available from tracker reads",
      ...(obsAt === undefined ? {} : { observedAt: obsAt }),
    });
  }

  const baseBranch = input.baseBranch ?? null;
  const baseHead = input.baseHead ?? null;
  if (baseBranch === null && baseHead === null) {
    gaps.push({
      kind: "base-unread",
      round: null,
      reason:
        "target base branch and revision were not available from board facts",
      ...(obsAt === undefined ? {} : { observedAt: obsAt }),
    });
  }

  const dependencyHoldsReleased = deduplicateDependencyHolds(
    input.dependencyHoldsReleased ?? [],
  );
  const recheckHints = recheckHintsFor(
    input.repo,
    input.pr,
    baseBranch,
    input.files,
    input.otherReady,
  );

  return {
    issuePriority,
    dependencyHoldsReleased,
    highRiskChangedLines: classified.highRiskChangedLines,
    totalChangedLines: classified.totalChangedLines,
    ...(classified.changeAreas === undefined
      ? {}
      : { changeAreas: classified.changeAreas }),
    baseBranch,
    baseHead,
    head: input.head,
    readySince: input.readySince,
    observedAt: input.observedAt,
    recheckHints,
    ...(gaps.length === 0 ? {} : { gaps }),
  };
}
