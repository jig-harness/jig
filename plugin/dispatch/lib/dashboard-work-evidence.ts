/**
 * Pure, portable builders for Work & round evidence (`WorkEvidence`,
 * `RoundEvidence`, `WorkChangeArea`, `ActivityInterval`, `EvidenceGap`).
 *
 * All outputs derive strictly from existing governed tick, ledger, launch,
 * and catalog records — zero live forge or tracker requests (ADR-0021).
 * Unobserved counts serialize as `null` alongside explicit gaps rather than
 * `0` or synthetic stalls, and overlapping build failures and merge conflicts
 * stay independent fields.
 */
import { matchesGlob } from "../../shared/glob.ts";
import { parseMs } from "../../shared/time.ts";
import type { ChangeAreaCatalog } from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import type { LedgerRoundObservation } from "../../skills/drive-pr/scripts/lib/state/ledger-round-evidence.ts";
import type {
  ActivityInterval,
  EvidenceGap,
  RoundEvidence,
  WorkChangeArea,
  WorkEvidence,
} from "./dashboard-relay-contract.ts";
import type { ThreadSample } from "./launches.ts";

/** Changed-line stats for one file in a pull request diff. */
export interface FileLineStat {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

/** Normalized change-area rule used to match paths and identify high-risk areas. */
export interface AreaRule {
  readonly area: string;
  readonly globs: readonly string[];
  readonly highRisk: boolean;
  readonly flags?: readonly string[];
  readonly serialized?: boolean;
}

/** Convert a parsed `ChangeAreaCatalog` into portable `AreaRule[]`. */
export function areaRulesFromCatalog(catalog: ChangeAreaCatalog): AreaRule[] {
  const rules: AreaRule[] = [];
  for (const [area, entry] of catalog) {
    const highRisk =
      entry.fields.reviewRisk === "high" || entry.flags.length > 0;
    rules.push({
      area,
      globs: entry.globs,
      highRisk,
      ...(entry.flags.length === 0 ? {} : { flags: entry.flags }),
      ...(entry.serialize ? { serialized: true } : {}),
    });
  }
  return rules;
}

/** Result of matching changed files against change-area rules. */
export interface ClassifiedFileStats {
  readonly changeAreas?: WorkChangeArea[];
  /** Changed lines in files matching >=1 high-risk area, counting each file at most once; `null` when unread. */
  readonly highRiskChangedLines: number | null;
  /** Total changed lines (`additions + deletions`) across all changed files; `null` when unread. */
  readonly totalChangedLines: number | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly gaps: EvidenceGap[];
}

/**
 * Classify changed files into change areas and sum high-risk changed lines.
 * Each file's changed lines are counted at most once even when multiple
 * sensitive/high-risk areas match the same file. Unread files or rules
 * produce explicit gaps and `null` counts rather than `0`.
 */
export function classifyChangedFiles(
  files: readonly FileLineStat[] | null | undefined,
  rules: readonly AreaRule[] | null | undefined,
  observedAt?: string,
): ClassifiedFileStats {
  const gaps: EvidenceGap[] = [];
  if (files == null) {
    gaps.push({
      kind: "files-unread",
      reason: "changed file statistics were not read for this pull request",
      ...(observedAt === undefined ? {} : { observedAt }),
    });
    if (rules == null) {
      gaps.push({
        kind: "areas-unread",
        reason: "change-area catalog was not read for this repository",
        ...(observedAt === undefined ? {} : { observedAt }),
      });
    }
    return {
      highRiskChangedLines: null,
      totalChangedLines: null,
      additions: null,
      deletions: null,
      gaps,
    };
  }

  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += Math.max(0, file.additions);
    deletions += Math.max(0, file.deletions);
  }
  const totalChangedLines = additions + deletions;

  if (rules == null) {
    gaps.push({
      kind: "areas-unread",
      reason: "change-area catalog was not read for this repository",
      ...(observedAt === undefined ? {} : { observedAt }),
    });
    return {
      highRiskChangedLines: null,
      totalChangedLines,
      additions,
      deletions,
      gaps,
    };
  }

  const matchedAreas = new Map<string, WorkChangeArea>();
  const countedHighRiskPaths = new Set<string>();
  let highRiskChangedLines = 0;

  for (const file of files) {
    let touchesHighRisk = false;
    for (const rule of rules) {
      if (!rule.globs.some((glob) => matchesGlob(file.path, glob))) continue;
      if (!matchedAreas.has(rule.area)) {
        matchedAreas.set(rule.area, {
          area: rule.area,
          highRisk: rule.highRisk,
          ...(rule.flags !== undefined && rule.flags.length > 0
            ? { flags: [...rule.flags] }
            : {}),
          ...(rule.serialized === true ? { serialized: true } : {}),
        });
      }
      if (rule.highRisk) touchesHighRisk = true;
    }
    // Count each changed file at most once across overlapping sensitive areas.
    if (touchesHighRisk && !countedHighRiskPaths.has(file.path)) {
      countedHighRiskPaths.add(file.path);
      highRiskChangedLines +=
        Math.max(0, file.additions) + Math.max(0, file.deletions);
    }
  }

  return {
    changeAreas: [...matchedAreas.values()],
    highRiskChangedLines,
    totalChangedLines,
    additions,
    deletions,
    gaps,
  };
}

/** Inputs to `buildRoundEvidence`, sourced from existing ledger + launch samples + tick facts. */
export interface RoundEvidenceInput {
  readonly currentRound: number | null;
  readonly currentHead: string | null;
  readonly ledgerRounds?: readonly LedgerRoundObservation[];
  readonly samples?: readonly ThreadSample[];
  /** Freshly observed CI/required check failure state for `currentRound`; `null` when unread. */
  readonly currentBuildFailed?: boolean | null;
  /** Freshly observed merge conflict state for `currentRound`; `null` when unread/UNKNOWN. */
  readonly currentHasConflict?: boolean | null;
  readonly observedAt?: string | null;
  readonly ledgerUnread?: string;
}

function firstObservedSamples(
  samples: readonly ThreadSample[],
): Map<number, ThreadSample> {
  const first = new Map<number, ThreadSample>();
  for (const sample of samples) {
    const existing = first.get(sample.round);
    if (existing === undefined || sample.at.localeCompare(existing.at) < 0)
      first.set(sample.round, sample);
  }
  return first;
}

/**
 * Build ordered per-round observations and explicit missing-evidence gaps.
 * Missing rounds, unread comments, unsampled threads, and unread CI/conflict
 * checks serialize as `null` + explicit `EvidenceGap` (never `0`).
 * Overlapping build failures and conflicts are kept as independent booleans.
 */
export function buildRoundEvidence(input: RoundEvidenceInput): {
  rounds: RoundEvidence[];
  gaps: EvidenceGap[];
} {
  const gaps: EvidenceGap[] = [];
  const obsAt = input.observedAt ?? undefined;
  if (input.ledgerUnread !== undefined) {
    gaps.push({
      kind: "ledger-unread",
      round: null,
      reason: input.ledgerUnread,
      ...(obsAt === undefined ? {} : { observedAt: obsAt }),
    });
  }

  const byRound = new Map<number, LedgerRoundObservation>();
  for (const obs of input.ledgerRounds ?? []) byRound.set(obs.round, obs);
  const sampleByRound = firstObservedSamples(input.samples ?? []);

  let maxRound = input.currentRound ?? 0;
  for (const round of byRound.keys()) if (round > maxRound) maxRound = round;
  for (const round of sampleByRound.keys())
    if (round > maxRound) maxRound = round;

  if (maxRound <= 0) return { rounds: [], gaps };

  const rounds: RoundEvidence[] = [];
  for (let round = 1; round <= maxRound; round++) {
    const ledgerObs = byRound.get(round);
    const sample = sampleByRound.get(round);
    const isCurrent = input.currentRound === round;
    const roundGaps: EvidenceGap[] = [];

    const head = ledgerObs?.head ?? (isCurrent ? input.currentHead : null);
    const newComments = ledgerObs?.newComments ?? null;
    const unresolvedThreads =
      sample?.threads ?? ledgerObs?.unresolvedThreads ?? null;
    const observedAt =
      sample?.at ??
      ledgerObs?.observedAt ??
      (isCurrent ? (input.observedAt ?? null) : null);
    const buildFailed =
      ledgerObs?.buildFailed ??
      (isCurrent ? (input.currentBuildFailed ?? null) : null);
    const hasConflict =
      ledgerObs?.hasConflict ??
      (isCurrent ? (input.currentHasConflict ?? null) : null);

    if (
      ledgerObs === undefined &&
      sample === undefined &&
      !(isCurrent && (buildFailed !== null || hasConflict !== null))
    ) {
      roundGaps.push({
        kind: "round-missing",
        round,
        reason: `round ${round} had no recorded observation`,
        ...(obsAt === undefined ? {} : { observedAt: obsAt }),
      });
    } else {
      if (newComments === null) {
        roundGaps.push({
          kind: "comments-unread",
          round,
          reason: `new comment count for round ${round} was not observed`,
          ...(obsAt === undefined ? {} : { observedAt: obsAt }),
        });
      }
      if (unresolvedThreads === null) {
        roundGaps.push({
          kind: "threads-unread",
          round,
          reason: `unresolved thread count for round ${round} was not sampled`,
          ...(obsAt === undefined ? {} : { observedAt: obsAt }),
        });
      }
      if (buildFailed === null) {
        roundGaps.push({
          kind: "checks-unread",
          round,
          reason: `CI check outcome for round ${round} was not observed`,
          ...(obsAt === undefined ? {} : { observedAt: obsAt }),
        });
      }
      if (hasConflict === null) {
        roundGaps.push({
          kind: "conflict-unread",
          round,
          reason: `mergeability for round ${round} was not freshly observed`,
          ...(obsAt === undefined ? {} : { observedAt: obsAt }),
        });
      }
    }

    gaps.push(...roundGaps);
    rounds.push({
      round,
      head,
      newComments,
      unresolvedThreads,
      observedAt,
      buildFailed,
      hasConflict,
      ...(roundGaps.length === 0 ? {} : { gaps: roundGaps }),
    });
  }

  return { rounds, gaps };
}

/** Inputs to `buildActivityIntervals`, derived from launch/tick/ledger timestamps. */
export interface ActivityIntervalsInput {
  readonly createdAt?: string | null;
  readonly heartbeat?: string | null;
  readonly nowIso: string;
  readonly waiting?: string | null;
  readonly drifting?: string | null;
  readonly agentState?: string | null;
  readonly agentSince?: string | null;
  readonly episodes?: ReadonlyArray<{
    readonly observedAt: string;
    readonly resetAt: string | null;
    readonly evidence: string;
  }>;
  readonly ciActions?: ReadonlyArray<{
    readonly at: string;
    readonly action: string;
    readonly detail: string;
  }>;
}

function spanMs(fromIso: string, toIso: string): number | null {
  const from = parseMs(fromIso);
  const to = parseMs(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return Math.max(0, to - from);
}

/**
 * Derive structured activity intervals (active, waiting, stalled, review, CI,
 * unknown) from existing timestamps. Missing start times emit an explicit
 * `intervals-unread` gap rather than claiming a stall from silence.
 */
export function buildActivityIntervals(input: ActivityIntervalsInput): {
  intervals: ActivityInterval[];
  gaps: EvidenceGap[];
} {
  if (
    input.createdAt == null ||
    !Number.isFinite(parseMs(input.createdAt)) ||
    !Number.isFinite(parseMs(input.nowIso))
  ) {
    return {
      intervals: [],
      gaps: [
        {
          kind: "intervals-unread",
          round: null,
          reason:
            "launch start time was not recorded; activity intervals are unknown",
          observedAt: input.nowIso,
        },
      ],
    };
  }

  const intervals: ActivityInterval[] = [];
  const start = input.createdAt;
  const end = input.nowIso;

  // Record explicit usage-limit wait episodes.
  for (const episode of input.episodes ?? []) {
    const to = episode.resetAt ?? end;
    intervals.push({
      kind: "waiting",
      from: episode.observedAt,
      to: episode.resetAt,
      durationMs: spanMs(episode.observedAt, to),
      detail: episode.evidence,
    });
  }

  // Record CI actions observed on the drive ledger.
  for (const ci of input.ciActions ?? []) {
    intervals.push({
      kind: "ci",
      from: ci.at,
      to: ci.at,
      durationMs: 0,
      detail: `${ci.action}: ${ci.detail}`,
    });
  }

  if (input.waiting !== null && input.waiting !== undefined) {
    const since = input.agentSince ?? input.heartbeat ?? start;
    if (since !== start) {
      intervals.push({
        kind: "active",
        from: start,
        to: since,
        durationMs: spanMs(start, since),
      });
    }
    intervals.push({
      kind: "stalled",
      from: since,
      to: null,
      durationMs: spanMs(since, end),
      detail: input.waiting,
    });
  } else if (input.drifting !== null && input.drifting !== undefined) {
    const since = input.heartbeat ?? start;
    if (since !== start) {
      intervals.push({
        kind: "active",
        from: start,
        to: since,
        durationMs: spanMs(start, since),
      });
    }
    intervals.push({
      kind: "review",
      from: since,
      to: null,
      durationMs: spanMs(since, end),
      detail: input.drifting,
    });
  } else if (input.agentState === "waiting" || input.agentState === "blocked") {
    const since = input.agentSince ?? input.heartbeat ?? start;
    if (since !== start) {
      intervals.push({
        kind: "active",
        from: start,
        to: since,
        durationMs: spanMs(start, since),
      });
    }
    intervals.push({
      kind: "waiting",
      from: since,
      to: null,
      durationMs: spanMs(since, end),
      detail: input.agentState,
    });
  } else {
    intervals.push({
      kind: "active",
      from: start,
      to: null,
      durationMs: spanMs(start, end),
    });
  }

  intervals.sort((a, b) => a.from.localeCompare(b.from));
  return { intervals, gaps: [] };
}

/** Compose complete `WorkEvidence` from existing governed tick/ledger/launch/catalog facts. */
export function buildWorkEvidence(
  input: RoundEvidenceInput &
    ActivityIntervalsInput & {
      readonly files?: readonly FileLineStat[] | null;
      readonly areaRules?: readonly AreaRule[] | null;
    },
): WorkEvidence {
  const roundPart = buildRoundEvidence(input);
  const intervalPart = buildActivityIntervals(input);
  const filePart =
    input.files !== undefined || input.areaRules !== undefined
      ? classifyChangedFiles(
          input.files,
          input.areaRules,
          input.observedAt ?? input.nowIso,
        )
      : null;

  const gaps = [
    ...roundPart.gaps,
    ...(filePart?.gaps ?? []),
    ...intervalPart.gaps,
  ];

  return {
    head: input.currentHead,
    observedAt: input.observedAt ?? input.nowIso,
    rounds: roundPart.rounds,
    gaps,
    ...(filePart?.changeAreas === undefined
      ? {}
      : { changeAreas: filePart.changeAreas }),
    ...(filePart === null
      ? {}
      : { additions: filePart.additions, deletions: filePart.deletions }),
    ...(intervalPart.intervals.length === 0
      ? {}
      : { intervals: intervalPart.intervals }),
  };
}
