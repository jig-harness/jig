/**
 * What the line's readers require of its entries, shared by the state
 * database's reader (`line-store.ts`) and the hub's, which assembles a
 * reported line (`hub/storage/reports.ts`). Portable: the hub's storage
 * imports it.
 */
import { NEED_ACTS } from "../../shared/acts.ts";
import { isDecisionDigest } from "../../shared/decisions/answer-digest.ts";
import { isTime } from "../../shared/time-guards.ts";

export const isString = (value: unknown): value is string =>
  typeof value === "string";
export const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export const nullOr =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    value === null || check(value);

export type Fields = Record<string, (value: unknown) => boolean>;

/** Whether `value` is a mapping whose listed fields each pass their check. */
export function hasFields(value: unknown, fields: Fields): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(fields).every(([name, check]) =>
      check((value as Record<string, unknown>)[name]),
    )
  );
}

/** Whether `value` is a list every entry of which has the listed fields. */
export function listOf(fields: Fields): (value: unknown) => boolean {
  return (value) =>
    Array.isArray(value) && value.every((entry) => hasFields(entry, fields));
}

const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";
const isOptionalString = (value: unknown): boolean =>
  value === undefined || isString(value);
const isOptionalNullString = (value: unknown): boolean =>
  value === undefined || value === null || isString(value);
const isOptionalNullNumber = (value: unknown): boolean =>
  value === undefined || value === null || isNumber(value);
const isSignature = (value: unknown): value is string =>
  isString(value) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
const isPositiveInteger = (value: unknown): boolean =>
  isNumber(value) && Number.isInteger(value) && value > 0;

const GAP_FIELDS: Fields = {
  kind: isString,
  round: (v) => v === undefined || v === null || isNumber(v),
  reason: isString,
  observedAt: isOptionalString,
};

const ROUND_EVIDENCE_FIELDS: Fields = {
  round: isNumber,
  head: nullOr(isString),
  newComments: nullOr(isNumber),
  unresolvedThreads: nullOr(isNumber),
  observedAt: nullOr(isString),
  buildFailed: nullOr(isBoolean),
  hasConflict: nullOr(isBoolean),
  gaps: (v) => v === undefined || listOf(GAP_FIELDS)(v),
};

const WORK_AREA_FIELDS: Fields = {
  area: isString,
  highRisk: isBoolean,
  flags: (v) => v === undefined || (Array.isArray(v) && v.every(isString)),
  serialized: (v) => v === undefined || isBoolean(v),
};

const ACTIVITY_INTERVAL_FIELDS: Fields = {
  kind: isString,
  from: isString,
  to: nullOr(isString),
  durationMs: nullOr(isNumber),
  detail: isOptionalString,
};

/** Optional Work evidence fields (`WorkEvidence`) on sessions and ready cards. */
export const isOptionalWorkEvidence = (value: unknown): boolean =>
  value === undefined ||
  hasFields(value, {
    head: nullOr(isString),
    observedAt: nullOr(isString),
    rounds: listOf(ROUND_EVIDENCE_FIELDS),
    gaps: listOf(GAP_FIELDS),
    changeAreas: (v) => v === undefined || listOf(WORK_AREA_FIELDS)(v),
    additions: isOptionalNullNumber,
    deletions: isOptionalNullNumber,
    intervals: (v) => v === undefined || listOf(ACTIVITY_INTERVAL_FIELDS)(v),
  });

/** Optional Merge ranking evidence fields (`MergeRankingEvidence`) on ready cards. */
export const isOptionalMergeEvidence = (value: unknown): boolean =>
  value === undefined ||
  hasFields(value, {
    issuePriority: isString,
    dependencyHoldsReleased: listOf({
      repo: isString,
      item: isString,
      title: nullOr(isString),
      url: nullOr(isString),
      source: (v) => v === "tracker-blocks" || v === "epic-plan",
    }),
    highRiskChangedLines: nullOr(isNumber),
    totalChangedLines: nullOr(isNumber),
    changeAreas: (v) => v === undefined || listOf(WORK_AREA_FIELDS)(v),
    baseBranch: nullOr(isString),
    baseHead: nullOr(isString),
    head: isString,
    readySince: isString,
    observedAt: nullOr(isString),
    recheckHints: listOf({
      pr: isNumber,
      head: isString,
      sharedFiles: (v) => Array.isArray(v) && v.every(isString),
      conflictConfirmed: isBoolean,
    }),
    gaps: (v) => v === undefined || listOf(GAP_FIELDS)(v),
  });

const INBOX_RECEIVER_FIELDS: Fields = {
  station: (v) =>
    v === "drive" || v === "followup" || v === "pickup" || v === "park",
  address: isString,
  host: isOptionalNullString,
  hostName: isOptionalNullString,
};

const INBOX_FIELDS: Fields = {
  questionId: isString,
  optionVersion: isString,
  receiver: (v) => hasFields(v, INBOX_RECEIVER_FIELDS),
  evidence: (v) => Array.isArray(v) && v.every(isString),
  submission: (v) =>
    hasFields(v, {
      state: isString,
      at: nullOr(isString),
    }),
  receipt: (v) =>
    hasFields(v, {
      state: isString,
      at: nullOr(isString),
    }),
};

/** Optional viewer-scoped aggregate summary counts (`LineSummaryCounts`). */
export const isOptionalSummary = (value: unknown): boolean =>
  value === undefined ||
  hasFields(value, {
    sessions: isNumber,
    needs: isNumber,
    ready: isNumber,
    mergeNow: isNumber,
    queue: isNumber,
    repos: isNumber,
    hosts: isNumber,
    openDecisions: isNumber,
  });

/** Optional server-aggregated Health summary (`DashboardHealthSummary`). */
export const isOptionalHealthSummary = (value: unknown): boolean =>
  value === undefined ||
  hasFields(value, {
    generatedAt: isString,
    windowDays: isNumber,
    capacity: nullOr((v) =>
      hasFields(v, {
        busySlots: nullOr(isNumber),
        totalSlots: nullOr(isNumber),
        occupancy: nullOr(isNumber),
        includedHosts: (h) => Array.isArray(h) && h.every(isString),
        excludedStaleHosts: (h) => Array.isArray(h) && h.every(isString),
        partialCoverage: isBoolean,
      }),
    ),
    merges: (v) =>
      hasFields(v, {
        total: isNumber,
        medianCycleMs: nullOr(isNumber),
        cycleSampleCount: isNumber,
      }),
    stalled: isNumber,
    occupancyHours: isNumber,
    series: listOf({
      day: isString,
      merges: isNumber,
      medianCycleMs: nullOr(isNumber),
      cycleSamples: isNumber,
      stalled: isNumber,
      occupancyHours: isNumber,
    }),
    hosts: listOf({
      host: isString,
      name: isString,
      health: (h) => h === "green" || h === "stale",
      reportAgeMs: nullOr(isNumber),
      lastReportAt: nullOr(isString),
      repositories: (r) => Array.isArray(r) && r.every(isString),
      includedInCapacity: isBoolean,
    }),
    fleetResourcesVisible: isBoolean,
  });

/** What the needs view reads of each decision. */
const DECISION_FIELDS: Fields = {
  digest: (value) => value === undefined || isDecisionDigest(value),
  parkedAt: (value) => value === undefined || isString(value),
  person: (value) => value === undefined || isString(value),
  key: isString,
  kind: (value) => value === "thread" || value === "finding",
  lines: (value) => Array.isArray(value) && value.every(isString),
  question: nullOr(isString),
  recommendation: nullOr(isString),
  decisionClass: nullOr(isString),
  options: (value) =>
    value === undefined ||
    listOf({
      name: isString,
      changes: nullOr(isString),
      costs: nullOr(isString),
      recommended: (v) => typeof v === "boolean",
      number: (v) => v === undefined || isNumber(v),
    })(value),
  steps: (value) =>
    value === undefined || (Array.isArray(value) && value.every(isString)),
  answers: (value) =>
    value === undefined ||
    listOf({
      author: isString,
      at: isString,
      url: isString,
      digest: (v) => v === undefined || isString(v),
      stale: (v) => v === undefined || hasFields(v, { digest: isString }),
      choice: (v) =>
        v === undefined ||
        hasFields(v, {
          option: isString,
          recommended: (r) => typeof r === "boolean",
          form: (f) => f === "approve" || f === "choose",
          note: (n) => n === undefined || isString(n),
        }),
    })(value),
  acted: (value) =>
    value === undefined ||
    value === null ||
    hasFields(value, {
      option: isString,
      author: isString,
      authenticatedBy: (v) =>
        v === undefined || v === "forge" || v === "tracker" || v === "tailnet",
      answer: (v) => v === undefined || isString(v),
      outcome: (v) =>
        v === null || v === "done" || v === "refused" || v === "held",
      detail: nullOr(isString),
    }),
  answerState: (value) =>
    value === undefined || value === "stale" || value === "disputed",
  unread: (value) => value === undefined || isString(value),
  answer: (value) =>
    value === undefined ||
    hasFields(value, {
      station: (v) => v === "drive" || v === "followup" || v === "pickup",
      address: isString,
      on: (v) => v === "pull-request" || v === "issue" || v === "tracker",
      framedBy: (v) => v === "session" || v === "dispatcher",
      repository: (v) => v === undefined || isString(v),
    }),
  inbox: (value) => value === undefined || hasFields(value, INBOX_FIELDS),
};

/** The fields every reader of a need relies on. */
export const NEED_FIELDS: Fields = {
  cause: isString,
  // A closed list: an act a later version adds would make this reader refuse the line, so the list stays closed across versions.
  act: (value) =>
    value === undefined || (NEED_ACTS as readonly unknown[]).includes(value),
  repo: isString,
  target: isString,
  since: isTime,
  reason: isString,
  question: (value) => value === undefined || value === null || isString(value),
  concluded: (value) =>
    value === undefined || value === null || isString(value),
  covers: (value) =>
    value === undefined || (Array.isArray(value) && value.every(isString)),
  // Absent fields are from snapshots written before anomalies were kept.
  category: (value) =>
    value === undefined || value === "anomaly" || value === "decision",
  signature: (value) => value === undefined || isSignature(value),
  incident: (value) =>
    value === undefined ||
    (hasFields(value, {
      signature: isSignature,
      count: isPositiveInteger,
      members: listOf({
        target: isString,
        since: isTime,
        // Older incident cards keep only their target and start. Newer cards
        // also retain the member need, which must be as readable as a need
        // stored directly on the line.
        details: (v) => v === undefined || isLineNeed(v),
      }),
      firstSeen: isTime,
      lastSeen: isTime,
    }) &&
      Array.isArray((value as { members?: unknown }).members) &&
      (value as { members: unknown[] }).members.length ===
        (value as { count: number }).count),
  decisions: listOf(DECISION_FIELDS),
  workspaces: Array.isArray,
  workspace: (value) =>
    value === undefined || value === null || isString(value),
};

/** Whether a persisted need's anomaly fields agree with one another. */
export function isLineNeed(value: unknown): boolean {
  if (!hasFields(value, NEED_FIELDS)) return false;
  const need = value as {
    category?: unknown;
    signature?: unknown;
    incident?: { signature?: unknown };
  };
  if (need.category !== "anomaly")
    return need.signature === undefined && need.incident === undefined;
  return (
    isSignature(need.signature) &&
    (need.incident === undefined || need.incident.signature === need.signature)
  );
}
