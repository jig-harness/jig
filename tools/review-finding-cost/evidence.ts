/**
 * Input schema and boundary validation for `review-finding-cost-evidence/v1`.
 * Keeps reviewer runs, finding appearances, downstream lifecycle events, and
 * independent grading verdicts separate, and rejects malformed records with
 * exact field paths. Missing measurements are represented explicitly as `null`
 * rather than coerced to zero.
 */
import { isRecord } from "../../plugin/shared/guards.ts";
import { parseMs } from "../../plugin/shared/time.ts";
import { SEVERITIES, type Severity } from "./protocol.ts";

export const SCHEMA_VERSION = "review-finding-cost-evidence/v1" as const;

export const SAMPLE_KINDS = [
  "ordinary",
  "control-positive",
  "control-negative",
] as const;
export type SampleKind = (typeof SAMPLE_KINDS)[number];

export const EVIDENCE_KINDS = [
  "reproduction",
  "failing-test",
  "code-trace",
  "spec-citation",
  "assertion-only",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const PRESENTATIONS = [
  "actionable-patch",
  "question",
  "comment",
] as const;
export type Presentation = (typeof PRESENTATIONS)[number];

export const EVENT_KINDS = [
  "verification",
  "disposition",
  "fix",
  "extra-round",
  "revert-or-undo",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const DISPOSITIONS = [
  "addressed",
  "rejected",
  "wont-fix",
  "deferred",
  "moot",
  "unresolved",
] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

export const DIAGNOSIS_VERDICTS = [
  "confirmed",
  "refuted",
  "disputed",
  "unknown",
] as const;
export type DiagnosisVerdict = (typeof DIAGNOSIS_VERDICTS)[number];

export const PATCH_VERDICTS = [
  "valid",
  "unnecessary",
  "harmful",
  "not-applicable",
  "unknown",
] as const;
export type PatchVerdict = (typeof PATCH_VERDICTS)[number];

export interface RevisionRecord {
  id: string;
  round: number;
  at: string;
}

export interface ReviewerRunRecord {
  id: string;
  reviewer: string;
  revision: string;
  round: number;
  at: string;
  /** Measured reviewer model/compute spend in USD, or null when unmeasured. */
  spendUsd: number | null;
  /** True when spendUsd is an estimate rather than a direct meter reading. */
  spendEstimated: boolean;
  /** Wall-clock wait for this reviewer run in ms, or null when unmeasured. */
  elapsedWaitMs: number | null;
  uncertainty?: string;
}

export interface Anchor {
  path: string;
  line: number;
}

export interface EvidenceItem {
  id: string;
  kind: EvidenceKind;
  summary: string;
  hasProofGap: boolean;
}

export interface FindingAppearance {
  id: string;
  reviewer: string;
  revision: string;
  round: number;
  at: string;
  /** Stable cause identifier linking reraises and moved anchors within a change. */
  cause: string;
  anchor: Anchor;
  severity: Severity;
  presentation: Presentation;
  proposedPatch: boolean;
  proofGap: boolean;
  claim: string;
  evidence: EvidenceItem[];
}

export interface LifecycleEvent {
  id: string;
  kind: EventKind;
  revision: string;
  round: number;
  at: string;
  /** Finding appearance ids this event acts on; >1 models a shared fix or shared round. */
  findingIds: string[];
  disposition?: Disposition;
  commit?: string;
  unnecessaryChange: boolean;
  /** Measured responding-agent spend in USD, or null when unmeasured. */
  respondingAgentSpendUsd: number | null;
  spendEstimated: boolean;
  /** Explicitly observed human active effort in minutes, or null when unobserved. Never inferred from wall time. */
  humanEffortMinutes: number | null;
  /** Wall-clock elapsed wait in ms, or null when unmeasured. */
  elapsedWaitMs: number | null;
  uncertainty?: string;
}

export interface IndependentVerdict {
  changeId: string;
  cause: string;
  diagnosisVerdict: DiagnosisVerdict;
  patchVerdict: PatchVerdict;
  gradedSeverity?: Severity;
  evidence: string;
  grader: string;
}

export interface MissingEventNote {
  changeId: string;
  cause?: string;
  expectedKind: EventKind | "verdict" | "reviewer-run";
  reason: string;
}

export interface ChangeRecord {
  id: string;
  sample: SampleKind;
  controlLabel?: string;
  revisions: RevisionRecord[];
  reviewerRuns: ReviewerRunRecord[];
  findings: FindingAppearance[];
  events: LifecycleEvent[];
}

export interface EvidenceDataset {
  schemaVersion: typeof SCHEMA_VERSION;
  datasetName: string;
  changes: ChangeRecord[];
  verdicts: IndependentVerdict[];
  missingEvents: MissingEventNote[];
}

const VALID_SAMPLE = new Set<string>(SAMPLE_KINDS);
const VALID_SEVERITY = new Set<string>(SEVERITIES);
const VALID_EVIDENCE_KIND = new Set<string>(EVIDENCE_KINDS);
const VALID_PRESENTATION = new Set<string>(PRESENTATIONS);
const VALID_EVENT_KIND = new Set<string>(EVENT_KINDS);
const VALID_DISPOSITION = new Set<string>(DISPOSITIONS);
const VALID_DIAGNOSIS = new Set<string>(DIAGNOSIS_VERDICTS);
const VALID_PATCH_VERDICT = new Set<string>(PATCH_VERDICTS);
const VALID_EXPECTED_KIND = new Set<string>([
  ...EVENT_KINDS,
  "verdict",
  "reviewer-run",
]);

function nonEmptyString(
  raw: unknown,
  where: string,
  errors: string[],
): string | null {
  if (typeof raw !== "string" || raw.trim() === "") {
    errors.push(`${where}: must be a non-empty string`);
    return null;
  }
  return raw.trim();
}

function isoInstant(
  raw: unknown,
  where: string,
  errors: string[],
): string | null {
  if (typeof raw !== "string" || Number.isNaN(parseMs(raw))) {
    errors.push(`${where}: must be a valid ISO 8601 instant`);
    return null;
  }
  return raw;
}

function nullableNonNegNumber(
  raw: unknown,
  where: string,
  errors: string[],
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    errors.push(`${where}: must be null or a finite number >= 0`);
    return null;
  }
  return raw;
}

function positiveInt(
  raw: unknown,
  where: string,
  errors: string[],
): number | null {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    errors.push(`${where}: must be a whole number >= 1`);
    return null;
  }
  return raw;
}

function enumField<T extends string>(
  raw: unknown,
  valid: Set<string>,
  where: string,
  errors: string[],
): T | null {
  if (typeof raw !== "string" || !valid.has(raw)) {
    errors.push(
      `${where}: must be one of ${[...valid].join(", ")} (got ${JSON.stringify(raw)})`,
    );
    return null;
  }
  return raw as T;
}

function optionalBool(
  raw: unknown,
  where: string,
  fallback: boolean,
  errors: string[],
): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") {
    errors.push(`${where}: must be a boolean`);
    return fallback;
  }
  return raw;
}

function optionalString(
  raw: unknown,
  where: string,
  errors: string[],
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    errors.push(`${where}: must be a non-empty string when present`);
    return undefined;
  }
  return raw.trim();
}

function parseObjectArray<T>(
  raw: unknown,
  where: string,
  errors: string[],
  parseOne: (item: Record<string, unknown>, loc: string) => T | null,
  requireNonEmpty = false,
): T[] {
  if (!Array.isArray(raw) || (requireNonEmpty && raw.length === 0)) {
    errors.push(
      `${where}: must be ${requireNonEmpty ? "a non-empty array" : "an array"}`,
    );
    return [];
  }
  const results: T[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `${where}[${i}]`;
    if (!isRecord(entry)) {
      errors.push(`${loc}: must be an object`);
      continue;
    }
    const parsed = parseOne(entry, loc);
    if (parsed !== null) results.push(parsed);
  }
  return results;
}

function trackUnique(
  id: string | null,
  seen: Set<string>,
  loc: string,
  label: string,
  errors: string[],
): void {
  if (id === null) return;
  if (seen.has(id)) errors.push(`${loc}: duplicate ${label} ${id}`);
  else seen.add(id);
}

interface RevisionMeta {
  id: string;
  revision: string;
  round: number;
  at: string;
}

function parseRevisionMeta(
  item: Record<string, unknown>,
  loc: string,
  revisionIds: Set<string>,
  seenIds: Set<string>,
  label: string,
  errors: string[],
): RevisionMeta | null {
  const id = nonEmptyString(item.id, `${loc}.id`, errors);
  const revision = nonEmptyString(item.revision, `${loc}.revision`, errors);
  const round = positiveInt(item.round, `${loc}.round`, errors);
  const at = isoInstant(item.at, `${loc}.at`, errors);
  trackUnique(id, seenIds, `${loc}.id`, label, errors);
  if (revision !== null && !revisionIds.has(revision)) {
    errors.push(`${loc}.revision: unknown revision ${revision}`);
  }
  if (id === null || revision === null || round === null || at === null) {
    return null;
  }
  return { id, revision, round, at };
}

function parseAnchor(
  raw: unknown,
  where: string,
  errors: string[],
): Anchor | null {
  if (!isRecord(raw)) {
    errors.push(`${where}: must be an object`);
    return null;
  }
  const path = nonEmptyString(raw.path, `${where}.path`, errors);
  const line = positiveInt(raw.line, `${where}.line`, errors);
  return path !== null && line !== null ? { path, line } : null;
}

function parseEvidenceItem(
  item: Record<string, unknown>,
  loc: string,
  errors: string[],
): EvidenceItem | null {
  const id = nonEmptyString(item.id, `${loc}.id`, errors);
  const kind = enumField<EvidenceKind>(
    item.kind,
    VALID_EVIDENCE_KIND,
    `${loc}.kind`,
    errors,
  );
  const summary = nonEmptyString(item.summary, `${loc}.summary`, errors);
  const hasProofGap = optionalBool(
    item.hasProofGap,
    `${loc}.hasProofGap`,
    kind === "assertion-only",
    errors,
  );
  if (id === null || kind === null || summary === null) return null;
  return { id, kind, summary, hasProofGap };
}

function parseRevisions(
  raw: unknown,
  where: string,
  errors: string[],
): RevisionRecord[] {
  const seen = new Set<string>();
  return parseObjectArray(
    raw,
    where,
    errors,
    (item, loc) => {
      const id = nonEmptyString(item.id, `${loc}.id`, errors);
      const round = positiveInt(item.round, `${loc}.round`, errors);
      const at = isoInstant(item.at, `${loc}.at`, errors);
      trackUnique(id, seen, `${loc}.id`, "revision", errors);
      return id !== null && round !== null && at !== null
        ? { id, round, at }
        : null;
    },
    true,
  );
}

function parseReviewerRuns(
  raw: unknown,
  where: string,
  revisionIds: Set<string>,
  errors: string[],
): ReviewerRunRecord[] {
  const seen = new Set<string>();
  return parseObjectArray(raw, where, errors, (item, loc) => {
    const meta = parseRevisionMeta(
      item,
      loc,
      revisionIds,
      seen,
      "reviewer run",
      errors,
    );
    const reviewer = nonEmptyString(item.reviewer, `${loc}.reviewer`, errors);
    const spendUsd = nullableNonNegNumber(
      item.spendUsd,
      `${loc}.spendUsd`,
      errors,
    );
    const spendEstimated = optionalBool(
      item.spendEstimated,
      `${loc}.spendEstimated`,
      false,
      errors,
    );
    const elapsedWaitMs = nullableNonNegNumber(
      item.elapsedWaitMs,
      `${loc}.elapsedWaitMs`,
      errors,
    );
    const uncertainty = optionalString(
      item.uncertainty,
      `${loc}.uncertainty`,
      errors,
    );
    if (meta === null || reviewer === null) return null;
    return {
      ...meta,
      reviewer,
      spendUsd,
      spendEstimated,
      elapsedWaitMs,
      ...(uncertainty !== undefined ? { uncertainty } : {}),
    };
  });
}

function parseFindingBody(
  item: Record<string, unknown>,
  loc: string,
  errors: string[],
) {
  const reviewer = nonEmptyString(item.reviewer, `${loc}.reviewer`, errors);
  const cause = nonEmptyString(item.cause, `${loc}.cause`, errors);
  const anchor = parseAnchor(item.anchor, `${loc}.anchor`, errors);
  const severity = enumField<Severity>(
    item.severity,
    VALID_SEVERITY,
    `${loc}.severity`,
    errors,
  );
  const presentation = enumField<Presentation>(
    item.presentation,
    VALID_PRESENTATION,
    `${loc}.presentation`,
    errors,
  );
  const proposedPatch = optionalBool(
    item.proposedPatch,
    `${loc}.proposedPatch`,
    presentation === "actionable-patch",
    errors,
  );
  const proofGap = optionalBool(
    item.proofGap,
    `${loc}.proofGap`,
    false,
    errors,
  );
  const claim = nonEmptyString(item.claim, `${loc}.claim`, errors);
  const evidence = parseObjectArray(
    item.evidence,
    `${loc}.evidence`,
    errors,
    (e, eLoc) => parseEvidenceItem(e, eLoc, errors),
  );
  if (
    reviewer === null ||
    cause === null ||
    anchor === null ||
    severity === null ||
    presentation === null ||
    claim === null
  ) {
    return null;
  }
  return {
    reviewer,
    cause,
    anchor,
    severity,
    presentation,
    proposedPatch,
    proofGap,
    claim,
    evidence,
  };
}

function parseFindings(
  raw: unknown,
  where: string,
  revisionIds: Set<string>,
  errors: string[],
): FindingAppearance[] {
  const seen = new Set<string>();
  return parseObjectArray(raw, where, errors, (item, loc) => {
    const meta = parseRevisionMeta(
      item,
      loc,
      revisionIds,
      seen,
      "finding id",
      errors,
    );
    const body = parseFindingBody(item, loc, errors);
    return meta !== null && body !== null ? { ...meta, ...body } : null;
  });
}

function parseFindingIdList(
  raw: unknown,
  loc: string,
  errors: string[],
): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`${loc}: must be a non-empty array of finding ids`);
    return [];
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const fid = nonEmptyString(raw[i], `${loc}[${i}]`, errors);
    if (fid === null) continue;
    if (seen.has(fid)) errors.push(`${loc}[${i}]: duplicate finding id ${fid}`);
    else {
      seen.add(fid);
      ids.push(fid);
    }
  }
  return ids;
}

function parseEventDisposition(
  kind: EventKind | null,
  raw: unknown,
  loc: string,
  errors: string[],
): Disposition | undefined {
  if (kind === "disposition") {
    return (
      enumField<Disposition>(raw, VALID_DISPOSITION, loc, errors) ?? undefined
    );
  }
  if (raw !== undefined) {
    errors.push(`${loc}: only valid on disposition events`);
  }
  return undefined;
}

function parseEventMeasurements(
  item: Record<string, unknown>,
  loc: string,
  errors: string[],
) {
  return {
    unnecessaryChange: optionalBool(
      item.unnecessaryChange,
      `${loc}.unnecessaryChange`,
      false,
      errors,
    ),
    respondingAgentSpendUsd: nullableNonNegNumber(
      item.respondingAgentSpendUsd,
      `${loc}.respondingAgentSpendUsd`,
      errors,
    ),
    spendEstimated: optionalBool(
      item.spendEstimated,
      `${loc}.spendEstimated`,
      false,
      errors,
    ),
    humanEffortMinutes: nullableNonNegNumber(
      item.humanEffortMinutes,
      `${loc}.humanEffortMinutes`,
      errors,
    ),
    elapsedWaitMs: nullableNonNegNumber(
      item.elapsedWaitMs,
      `${loc}.elapsedWaitMs`,
      errors,
    ),
    uncertainty: optionalString(item.uncertainty, `${loc}.uncertainty`, errors),
  };
}

function parseEvents(
  raw: unknown,
  where: string,
  revisionIds: Set<string>,
  errors: string[],
): LifecycleEvent[] {
  const seen = new Set<string>();
  return parseObjectArray(raw, where, errors, (item, loc) => {
    const meta = parseRevisionMeta(
      item,
      loc,
      revisionIds,
      seen,
      "event id",
      errors,
    );
    const kind = enumField<EventKind>(
      item.kind,
      VALID_EVENT_KIND,
      `${loc}.kind`,
      errors,
    );
    const findingIds = parseFindingIdList(
      item.findingIds,
      `${loc}.findingIds`,
      errors,
    );
    const disposition = parseEventDisposition(
      kind,
      item.disposition,
      `${loc}.disposition`,
      errors,
    );
    const commit = optionalString(item.commit, `${loc}.commit`, errors);
    const measurements = parseEventMeasurements(item, loc, errors);
    if (meta === null || kind === null || findingIds.length === 0) return null;
    const { uncertainty, ...rest } = measurements;
    return {
      ...meta,
      kind,
      findingIds,
      ...rest,
      ...(disposition !== undefined ? { disposition } : {}),
      ...(commit !== undefined ? { commit } : {}),
      ...(uncertainty !== undefined ? { uncertainty } : {}),
    };
  });
}

function parseOptionalVerdictFields(
  item: Record<string, unknown>,
  loc: string,
  errors: string[],
) {
  const patchVerdict =
    item.patchVerdict === undefined
      ? ("not-applicable" as PatchVerdict)
      : enumField<PatchVerdict>(
          item.patchVerdict,
          VALID_PATCH_VERDICT,
          `${loc}.patchVerdict`,
          errors,
        );
  const gradedSeverity =
    item.gradedSeverity === undefined
      ? undefined
      : (enumField<Severity>(
          item.gradedSeverity,
          VALID_SEVERITY,
          `${loc}.gradedSeverity`,
          errors,
        ) ?? undefined);
  return { patchVerdict, gradedSeverity };
}

function parseOneVerdict(
  item: Record<string, unknown>,
  loc: string,
  changeIds: Set<string>,
  seen: Set<string>,
  errors: string[],
): IndependentVerdict | null {
  const changeId = nonEmptyString(item.changeId, `${loc}.changeId`, errors);
  const cause = nonEmptyString(item.cause, `${loc}.cause`, errors);
  const diagnosisVerdict = enumField<DiagnosisVerdict>(
    item.diagnosisVerdict,
    VALID_DIAGNOSIS,
    `${loc}.diagnosisVerdict`,
    errors,
  );
  const { patchVerdict, gradedSeverity } = parseOptionalVerdictFields(
    item,
    loc,
    errors,
  );
  const evidence = nonEmptyString(item.evidence, `${loc}.evidence`, errors);
  const grader = nonEmptyString(item.grader, `${loc}.grader`, errors);
  if (changeId !== null && !changeIds.has(changeId)) {
    errors.push(`${loc}.changeId: unknown change ${changeId}`);
  }
  if (changeId !== null && cause !== null) {
    trackUnique(
      `${changeId}::${normalizeCause(cause)}`,
      seen,
      loc,
      "verdict",
      errors,
    );
  }
  const missing =
    changeId === null ||
    cause === null ||
    diagnosisVerdict === null ||
    patchVerdict === null ||
    evidence === null ||
    grader === null;
  if (missing) return null;
  return {
    changeId,
    cause,
    diagnosisVerdict,
    patchVerdict,
    ...(gradedSeverity !== undefined ? { gradedSeverity } : {}),
    evidence,
    grader,
  };
}

function parseVerdicts(
  raw: unknown,
  where: string,
  changeIds: Set<string>,
  errors: string[],
): IndependentVerdict[] {
  const seen = new Set<string>();
  return parseObjectArray(raw, where, errors, (item, loc) =>
    parseOneVerdict(item, loc, changeIds, seen, errors),
  );
}

function parseMissingEvents(
  raw: unknown,
  where: string,
  changeIds: Set<string>,
  errors: string[],
): MissingEventNote[] {
  if (raw === undefined) return [];
  return parseObjectArray(raw, where, errors, (item, loc) => {
    const changeId = nonEmptyString(item.changeId, `${loc}.changeId`, errors);
    const cause = optionalString(item.cause, `${loc}.cause`, errors);
    const expectedKind = enumField<MissingEventNote["expectedKind"]>(
      item.expectedKind,
      VALID_EXPECTED_KIND,
      `${loc}.expectedKind`,
      errors,
    );
    const reason = nonEmptyString(item.reason, `${loc}.reason`, errors);
    if (changeId !== null && !changeIds.has(changeId)) {
      errors.push(`${loc}.changeId: unknown change ${changeId}`);
    }
    if (changeId === null || expectedKind === null || reason === null) {
      return null;
    }
    return {
      changeId,
      ...(cause !== undefined ? { cause } : {}),
      expectedKind,
      reason,
    };
  });
}

function parseOneChange(
  item: Record<string, unknown>,
  loc: string,
  changeIds: Set<string>,
  errors: string[],
): ChangeRecord | null {
  const id = nonEmptyString(item.id, `${loc}.id`, errors);
  const sample = enumField<SampleKind>(
    item.sample,
    VALID_SAMPLE,
    `${loc}.sample`,
    errors,
  );
  const controlLabel = optionalString(
    item.controlLabel,
    `${loc}.controlLabel`,
    errors,
  );
  trackUnique(id, changeIds, `${loc}.id`, "change id", errors);
  const revisions = parseRevisions(item.revisions, `${loc}.revisions`, errors);
  const revisionIds = new Set(revisions.map((r) => r.id));
  const reviewerRuns = parseReviewerRuns(
    item.reviewerRuns,
    `${loc}.reviewerRuns`,
    revisionIds,
    errors,
  );
  const findings = parseFindings(
    item.findings,
    `${loc}.findings`,
    revisionIds,
    errors,
  );
  const events = parseEvents(item.events, `${loc}.events`, revisionIds, errors);
  if (id === null || sample === null) return null;
  return {
    id,
    sample,
    ...(controlLabel !== undefined ? { controlLabel } : {}),
    revisions,
    reviewerRuns,
    findings,
    events,
  };
}

/** Normalize a stable cause identifier so whitespace and case do not split one cause. */
export function normalizeCause(cause: string): string {
  return cause.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Parse and strictly validate a `review-finding-cost-evidence/v1` dataset. */
export function parseEvidence(raw: unknown): {
  dataset?: EvidenceDataset;
  errors: string[];
} {
  if (!isRecord(raw)) return { errors: ["evidence: must be an object"] };
  const errors: string[] = [];
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    errors.push(
      `schemaVersion: must be ${JSON.stringify(SCHEMA_VERSION)} (got ${JSON.stringify(raw.schemaVersion)})`,
    );
  }
  const datasetName = nonEmptyString(raw.datasetName, "datasetName", errors);
  const changeIds = new Set<string>();
  const changes = parseObjectArray(
    raw.changes,
    "changes",
    errors,
    (item, loc) => parseOneChange(item, loc, changeIds, errors),
    true,
  );
  const verdicts = parseVerdicts(raw.verdicts, "verdicts", changeIds, errors);
  const missingEvents = parseMissingEvents(
    raw.missingEvents,
    "missingEvents",
    changeIds,
    errors,
  );
  if (errors.length > 0 || datasetName === null) return { errors };
  return {
    dataset: {
      schemaVersion: SCHEMA_VERSION,
      datasetName,
      changes,
      verdicts,
      missingEvents,
    },
    errors: [],
  };
}
