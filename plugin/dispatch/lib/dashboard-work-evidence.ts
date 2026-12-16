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

/** Most per-round observations rendered in one work evidence block. */
const ROUND_EVIDENCE_RENDER_WINDOW = 100;

/** Changed-line stats for one file in a pull request diff; counts are `null` when unread. */
export interface FileLineStat {
  readonly path: string;
  readonly additions: number | null;
  readonly deletions: number | null;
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

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function lineCount(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_SAFE
    ? value
    : null;
}

function unreadCountGap(
  path: string,
  observedAt: string | undefined,
): EvidenceGap {
  return {
    kind: "line-counts-unread",
    reason: `changed line counts for ${path} were not read`,
    ...(observedAt === undefined ? {} : { observedAt }),
  };
}

function totalsOf(
  files: readonly FileLineStat[],
  gaps: EvidenceGap[],
  observedAt: string | undefined,
): Pick<
  ClassifiedFileStats,
  "highRiskChangedLines" | "totalChangedLines" | "additions" | "deletions"
> {
  let additions = 0;
  let deletions = 0;
  let known = true;
  for (const file of files) {
    const add = lineCount(file.additions);
    const del = lineCount(file.deletions);
    if (add === null || del === null) {
      known = false;
      gaps.push(unreadCountGap(file.path, observedAt));
      continue;
    }
    additions += add;
    deletions += del;
  }
  return {
    highRiskChangedLines: null,
    totalChangedLines: known ? additions + deletions : null,
    additions: known ? additions : null,
    deletions: known ? deletions : null,
  };
}

function areaOfRule(rule: AreaRule): WorkChangeArea {
  return {
    area: rule.area,
    highRisk: rule.highRisk,
    ...(rule.flags !== undefined && rule.flags.length > 0
      ? { flags: [...rule.flags] }
      : {}),
    ...(rule.serialized === true ? { serialized: true } : {}),
  };
}

function matchFileAreas(
  path: string,
  rules: readonly AreaRule[],
  matched: Map<string, WorkChangeArea>,
): boolean {
  let highRisk = false;
  for (const rule of rules) {
    if (!rule.globs.some((glob) => matchesGlob(path, glob))) continue;
    if (!matched.has(rule.area)) matched.set(rule.area, areaOfRule(rule));
    if (rule.highRisk) highRisk = true;
  }
  return highRisk;
}

interface HighRiskTotals {
  paths: Set<string>;
  lines: number;
  known: boolean;
}

function addHighRiskFile(
  file: FileLineStat,
  values: { add: number | null; del: number | null; known: boolean },
  touchesHighRisk: boolean,
  totals: HighRiskTotals,
): void {
  if (!touchesHighRisk || totals.paths.has(file.path)) return;
  totals.paths.add(file.path);
  if (!values.known) {
    totals.known = false;
    return;
  }
  totals.lines += (values.add as number) + (values.del as number);
}

function classifyWithRules(
  files: readonly FileLineStat[],
  rules: readonly AreaRule[],
  observedAt: string | undefined,
  gaps: EvidenceGap[],
): ClassifiedFileStats {
  const matchedAreas = new Map<string, WorkChangeArea>();
  const highRisk: HighRiskTotals = {
    paths: new Set(),
    lines: 0,
    known: true,
  };
  for (const file of files) {
    const add = lineCount(file.additions);
    const del = lineCount(file.deletions);
    const known = add !== null && del !== null;
    if (!known) gaps.push(unreadCountGap(file.path, observedAt));
    const touchesHighRisk = matchFileAreas(file.path, rules, matchedAreas);
    addHighRiskFile(file, { add, del, known }, touchesHighRisk, highRisk);
  }
  const totals = totalsOf(files, [], observedAt);
  return {
    changeAreas: [...matchedAreas.values()],
    highRiskChangedLines: highRisk.known ? highRisk.lines : null,
    totalChangedLines: totals.totalChangedLines,
    additions: totals.additions,
    deletions: totals.deletions,
    gaps,
  };
}

function unreadClassifyGaps(
  filesMissing: boolean,
  rulesMissing: boolean,
  observedAt: string | undefined,
): EvidenceGap[] {
  const gaps: EvidenceGap[] = [];
  if (filesMissing)
    gaps.push({
      kind: "files-unread",
      reason: "changed file statistics were not read for this pull request",
      ...(observedAt === undefined ? {} : { observedAt }),
    });
  if (rulesMissing)
    gaps.push({
      kind: "areas-unread",
      reason: "change-area catalog was not read for this repository",
      ...(observedAt === undefined ? {} : { observedAt }),
    });
  return gaps;
}

/**
 * Classify changed files into change areas and sum high-risk changed lines.
 * Each file's changed lines are counted at most once even when multiple
 * sensitive/high-risk areas match the same file. Unread files, counts or rules
 * produce explicit gaps and `null` counts rather than `0`.
 */
export function classifyChangedFiles(
  files: readonly FileLineStat[] | null | undefined,
  rules: readonly AreaRule[] | null | undefined,
  observedAt?: string,
): ClassifiedFileStats {
  if (files == null)
    return {
      highRiskChangedLines: null,
      totalChangedLines: null,
      additions: null,
      deletions: null,
      gaps: unreadClassifyGaps(true, rules == null, observedAt),
    };
  const gaps = unreadClassifyGaps(false, rules == null, observedAt);
  if (rules == null) return { ...totalsOf(files, gaps, observedAt), gaps };
  return classifyWithRules(files, rules, observedAt, gaps);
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

function observationTime(value: string | null | undefined): string | null {
  return value != null && Number.isFinite(parseMs(value)) ? value : null;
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

interface RoundSources {
  readonly ledgerObs: LedgerRoundObservation | undefined;
  readonly sample: ThreadSample | undefined;
  readonly isCurrent: boolean;
  readonly input: RoundEvidenceInput;
}

function chosenThreadObservation(
  ledgerObs: LedgerRoundObservation | undefined,
  sample: ThreadSample | undefined,
): { count: number | null; at: string | null } {
  const ledgerCount = ledgerObs?.unresolvedThreads ?? null;
  const ledgerAt = observationTime(ledgerObs?.observedAt);
  const sampleAt = sample === undefined ? null : observationTime(sample.at);
  if (ledgerCount !== null && sample !== undefined) {
    const ledgerMs = ledgerAt === null ? Infinity : parseMs(ledgerAt);
    const sampleMs = sampleAt === null ? Infinity : parseMs(sampleAt);
    return ledgerMs < sampleMs
      ? { count: ledgerCount, at: ledgerAt }
      : { count: sample.threads, at: sampleAt };
  }
  if (sample !== undefined) return { count: sample.threads, at: sampleAt };
  if (ledgerCount !== null) return { count: ledgerCount, at: ledgerAt };
  return { count: null, at: null };
}

function gapAt(
  kind: EvidenceGap["kind"],
  reason: string,
  round: number | null,
  observedAt: string | undefined,
): EvidenceGap {
  return {
    kind,
    round,
    reason,
    ...(observedAt === undefined ? {} : { observedAt }),
  };
}

interface RoundValues {
  head: string | null;
  newComments: number | null;
  unresolvedThreads: number | null;
  observedAt: string | null;
  buildFailed: boolean | null;
  hasConflict: boolean | null;
  present: boolean;
}

function currentValue<T>(
  value: T | null | undefined,
  isCurrent: boolean,
): T | null {
  return isCurrent ? (value ?? null) : null;
}

function ledgerField<T>(
  ledgerObs: LedgerRoundObservation | undefined,
  pick: (obs: LedgerRoundObservation) => T | null,
): T | null {
  return ledgerObs === undefined ? null : pick(ledgerObs);
}

function mergedObservation<T>(
  fresh: T | null,
  ledgerObs: LedgerRoundObservation | undefined,
  pick: (obs: LedgerRoundObservation) => T | null,
): T | null {
  return fresh ?? ledgerField(ledgerObs, pick);
}

function headFor(
  ledgerObs: LedgerRoundObservation | undefined,
  isCurrent: boolean,
  currentHead: string | null,
): string | null {
  const reported = ledgerField(ledgerObs, (obs) => obs.head);
  return reported ?? (isCurrent ? currentHead : null);
}

function observedAtFor(
  threadAt: string | null,
  ledgerObs: LedgerRoundObservation | undefined,
  isCurrent: boolean,
  observedAtIso: string | null,
): string | null {
  const ledgerAt = ledgerField(ledgerObs, (obs) =>
    observationTime(obs.observedAt),
  );
  return threadAt ?? ledgerAt ?? (isCurrent ? observedAtIso : null);
}

function roundIsPresent(
  ledgerObs: LedgerRoundObservation | undefined,
  sample: ThreadSample | undefined,
  isCurrent: boolean,
  buildFailed: boolean | null,
  hasConflict: boolean | null,
): boolean {
  if (ledgerObs !== undefined || sample !== undefined) return true;
  return isCurrent && (buildFailed !== null || hasConflict !== null);
}

function roundValues(sources: RoundSources): RoundValues {
  const { ledgerObs, sample, isCurrent, input } = sources;
  const observedAtIso = observationTime(input.observedAt);
  const thread = chosenThreadObservation(ledgerObs, sample);
  const buildFailed = mergedObservation(
    currentValue(input.currentBuildFailed, isCurrent),
    ledgerObs,
    (obs) => obs.buildFailed,
  );
  const hasConflict = mergedObservation(
    currentValue(input.currentHasConflict, isCurrent),
    ledgerObs,
    (obs) => obs.hasConflict,
  );
  return {
    head: headFor(ledgerObs, isCurrent, input.currentHead),
    newComments: ledgerField(ledgerObs, (obs) => obs.newComments),
    unresolvedThreads: thread.count,
    observedAt: observedAtFor(thread.at, ledgerObs, isCurrent, observedAtIso),
    buildFailed,
    hasConflict,
    present: roundIsPresent(
      ledgerObs,
      sample,
      isCurrent,
      buildFailed,
      hasConflict,
    ),
  };
}

function roundGapsFor(
  round: number,
  values: RoundValues,
  observedAt: string | undefined,
): EvidenceGap[] {
  if (!values.present)
    return [
      gapAt(
        "round-missing",
        `round ${round} had no recorded observation`,
        round,
        observedAt,
      ),
    ];
  const gaps: EvidenceGap[] = [];
  if (values.newComments === null)
    gaps.push(
      gapAt(
        "comments-unread",
        `new comment count for round ${round} was not observed`,
        round,
        observedAt,
      ),
    );
  if (values.unresolvedThreads === null)
    gaps.push(
      gapAt(
        "threads-unread",
        `unresolved thread count for round ${round} was not sampled`,
        round,
        observedAt,
      ),
    );
  if (values.buildFailed === null)
    gaps.push(
      gapAt(
        "checks-unread",
        `CI check outcome for round ${round} was not observed`,
        round,
        observedAt,
      ),
    );
  if (values.hasConflict === null)
    gaps.push(
      gapAt(
        "conflict-unread",
        `mergeability for round ${round} was not freshly observed`,
        round,
        observedAt,
      ),
    );
  return gaps;
}

function buildRoundEntry(
  round: number,
  sources: RoundSources,
): { entry: RoundEvidence; gaps: EvidenceGap[] } {
  const values = roundValues(sources);
  const observedAt = observationTime(sources.input.observedAt) ?? undefined;
  const gaps = roundGapsFor(round, values, observedAt);
  return {
    gaps,
    entry: {
      round,
      head: values.head,
      newComments: values.newComments,
      unresolvedThreads: values.unresolvedThreads,
      observedAt: values.observedAt,
      buildFailed: values.buildFailed,
      hasConflict: values.hasConflict,
      ...(gaps.length === 0 ? {} : { gaps }),
    },
  };
}

function maxRoundOf(
  currentRound: number | null,
  byRound: ReadonlyMap<number, LedgerRoundObservation>,
  sampleByRound: ReadonlyMap<number, ThreadSample>,
): number {
  const valid = (round: number): number =>
    Number.isSafeInteger(round) && round > 0 ? round : 0;
  const rounds = [
    valid(currentRound ?? 0),
    ...[...byRound.keys()].map(valid),
    ...[...sampleByRound.keys()].map(valid),
  ];
  return Math.max(0, ...rounds);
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
  const obsAt = observationTime(input.observedAt) ?? undefined;
  if (input.ledgerUnread !== undefined)
    gaps.push(gapAt("ledger-unread", input.ledgerUnread, null, obsAt));

  const byRound = new Map<number, LedgerRoundObservation>();
  for (const obs of input.ledgerRounds ?? []) byRound.set(obs.round, obs);
  const sampleByRound = firstObservedSamples(input.samples ?? []);
  const maxRound = maxRoundOf(input.currentRound, byRound, sampleByRound);
  if (maxRound <= 0) return { rounds: [], gaps };

  const firstRound = Math.max(1, maxRound - ROUND_EVIDENCE_RENDER_WINDOW + 1);
  if (firstRound > 1)
    gaps.push(
      gapAt(
        "round-window",
        `rounds 1-${firstRound - 1} were outside the rendered round window`,
        null,
        obsAt,
      ),
    );

  const rounds: RoundEvidence[] = [];
  for (let round = firstRound; round <= maxRound; round++) {
    const built = buildRoundEntry(round, {
      ledgerObs: byRound.get(round),
      sample: sampleByRound.get(round),
      isCurrent: input.currentRound === round,
      input,
    });
    gaps.push(...built.gaps);
    rounds.push(built.entry);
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

function observedSince(
  value: string | null | undefined,
  start: string,
  end: string,
): string | null {
  const at = observationTime(value);
  if (at === null) return null;
  const atMs = parseMs(at);
  if (atMs < parseMs(start) || atMs > parseMs(end)) return null;
  return at;
}

function interval(
  kind: ActivityInterval["kind"],
  from: string,
  to: string | null,
  end: string,
  detail?: string,
): ActivityInterval {
  return {
    kind,
    from,
    to,
    durationMs: to === null ? spanMs(from, end) : spanMs(from, to),
    ...(detail === undefined ? {} : { detail }),
  };
}

function unreadIntervalsGap(reason: string, observedAt: string): EvidenceGap {
  return { kind: "intervals-unread", round: null, reason, observedAt };
}

function episodeIntervals(
  input: ActivityIntervalsInput,
  end: string,
): ActivityInterval[] {
  return (input.episodes ?? []).map((episode) =>
    interval(
      "waiting",
      episode.observedAt,
      episode.resetAt,
      end,
      episode.evidence,
    ),
  );
}

function ciIntervals(input: ActivityIntervalsInput): ActivityInterval[] {
  return (input.ciActions ?? []).map((ci) => ({
    kind: "ci",
    from: ci.at,
    to: ci.at,
    durationMs: 0,
    detail: `${ci.action}: ${ci.detail}`,
  }));
}

function transitionIntervals(
  start: string,
  end: string,
  since: string | null,
  kind: ActivityInterval["kind"],
  detail: string,
  unreadReason: string,
): { intervals: ActivityInterval[]; gaps: EvidenceGap[] } {
  if (since === null)
    return {
      intervals: [interval("unknown", start, null, end, detail)],
      gaps: [unreadIntervalsGap(unreadReason, end)],
    };
  return {
    intervals: [
      ...(since === start ? [] : [interval("active", start, since, end)]),
      interval(kind, since, null, end, detail),
    ],
    gaps: [],
  };
}

function branchIntervals(
  input: ActivityIntervalsInput,
  since: string | null,
  start: string,
  end: string,
): { intervals: ActivityInterval[]; gaps: EvidenceGap[] } {
  if (input.waiting != null)
    return transitionIntervals(
      start,
      end,
      since,
      "stalled",
      input.waiting,
      "waiting start time was not observed; activity intervals are unknown",
    );
  if (input.drifting != null)
    return transitionIntervals(
      start,
      end,
      since,
      "review",
      input.drifting,
      "review start time was not observed; activity intervals are unknown",
    );
  if (input.agentState === "waiting" || input.agentState === "blocked")
    return transitionIntervals(
      start,
      end,
      since,
      "waiting",
      input.agentState,
      "agent waiting start time was not observed; activity intervals are unknown",
    );
  if (input.agentState != null)
    return {
      intervals: [interval("active", start, null, end)],
      gaps: [],
    };
  return {
    intervals: [
      interval("unknown", start, null, end, "runtime state was not observed"),
    ],
    gaps: [
      unreadIntervalsGap(
        "runtime state was not observed; activity intervals are unknown",
        end,
      ),
    ],
  };
}

function observedIntervals(
  input: ActivityIntervalsInput,
  start: string,
  end: string,
): { intervals: ActivityInterval[]; gaps: EvidenceGap[] } {
  const since = observedSince(input.agentSince, start, end);
  const branch = branchIntervals(input, since, start, end);
  return {
    intervals: [
      ...episodeIntervals(input, end),
      ...ciIntervals(input),
      ...branch.intervals,
    ],
    gaps: branch.gaps,
  };
}

/**
 * Derive structured activity intervals (active, waiting, stalled, review, CI,
 * unknown) from existing timestamps. Missing start or transition times emit
 * explicit `intervals-unread` gaps and `unknown` intervals rather than
 * claiming a stall or active time from silence.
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
  const start = input.createdAt;
  const end = input.nowIso;
  const observed = observedIntervals(input, start, end);
  observed.intervals.sort((a, b) => a.from.localeCompare(b.from));
  return observed;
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

  return {
    head: input.currentHead,
    observedAt: input.observedAt ?? input.nowIso,
    rounds: roundPart.rounds,
    gaps: [...roundPart.gaps, ...(filePart?.gaps ?? []), ...intervalPart.gaps],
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
