/**
 * Reading a handoff record from JSON. Instants may be ISO 8601 strings or
 * milliseconds since the epoch. Malformed input names the field and what
 * it expected, so a record that cannot be read is never read as one that
 * owes nothing.
 */
import { parseMs } from "../../plugin/shared/time.ts";
import type { Admission, Window, WindowMeasures } from "./admission.ts";
import type {
  Baseline,
  DeliveryRecord,
  Finding,
  Goal,
  Handoff,
  Intervention,
  NoCheckOwed,
  Observation,
  ReviewRecord,
} from "./handoff.ts";
import { normalizeIdentity } from "./review.ts";

/** A handoff record that cannot be read as the schema defines it. */
export class HandoffRecordError extends Error {
  override name = "HandoffRecordError";
  readonly code = "invalid-handoff-record";
}

function mapping(value: unknown, path: string): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
  throw new HandoffRecordError(`${path} must be an object`);
}

function list(value: unknown, path: string): unknown[] {
  if (Array.isArray(value)) return value;
  throw new HandoffRecordError(`${path} must be an array`);
}

function text(value: unknown, path: string): string {
  if (typeof value === "string") return value;
  throw new HandoffRecordError(`${path} must be a string`);
}

function number(value: unknown, path: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new HandoffRecordError(`${path} must be a number`);
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value === "boolean") return value;
  throw new HandoffRecordError(`${path} must be a boolean`);
}

/** The largest millisecond distance from the epoch that renders as a date. */
const MAX_INSTANT_MS = 8.64e15;

function instant(value: unknown, path: string): number {
  if (typeof value === "number" && Math.abs(value) <= MAX_INSTANT_MS)
    return value;
  if (typeof value === "string") {
    const ms = parseMs(value);
    if (Number.isFinite(ms)) return ms;
  }
  throw new HandoffRecordError(`${path} is not an instant`);
}

function pick<T extends string>(
  value: unknown,
  path: string,
  options: readonly T[],
  expected: string,
): T {
  if (typeof value === "string" && options.includes(value as T))
    return value as T;
  throw new HandoffRecordError(`${path} must be ${expected}`);
}

function strings(value: unknown, path: string): string[] {
  return list(value, path).map((item, index) =>
    text(item, `${path}[${index}]`),
  );
}

function parseTeams(value: unknown, path: string): string[] {
  return list(value, path).map((item, index) => {
    const itemPath = `${path}[${index}]`;
    const team = text(item, itemPath);
    if (normalizeIdentity(team) === "")
      throw new HandoffRecordError(`${itemPath} must name a team`);
    return team;
  });
}

function optional<T>(
  raw: Record<string, unknown>,
  key: string,
  parse: (value: unknown, path: string) => T,
): T | undefined {
  const value = raw[key];
  return value === undefined ? undefined : parse(value, key);
}

function parseWindow(value: unknown, path: string): Window {
  const raw = mapping(value, path);
  return {
    fromMs: instant(raw.from, `${path}.from`),
    toMs: instant(raw.to, `${path}.to`),
  };
}

function parseBaseline(value: unknown, path: string): Baseline {
  const raw = mapping(value, path);
  return {
    value: number(raw.value, `${path}.value`),
    unit: text(raw.unit, `${path}.unit`),
    window: parseWindow(raw.window, `${path}.window`),
  };
}

function parseGoal(value: unknown, path: string): Goal {
  const raw = mapping(value, path);
  return {
    effect: text(raw.effect, `${path}.effect`),
    scope: text(raw.scope, `${path}.scope`),
    baseline: parseBaseline(raw.baseline, `${path}.baseline`),
    direction: pick(
      raw.direction,
      `${path}.direction`,
      ["increase", "decrease"],
      "increase or decrease",
    ),
    regressionTolerance: number(
      raw.regressionTolerance,
      `${path}.regressionTolerance`,
    ),
    comparisonWindow: parseWindow(
      raw.comparisonWindow,
      `${path}.comparisonWindow`,
    ),
    owner: text(raw.owner, `${path}.owner`),
    dueDateMs: instant(raw.dueDate, `${path}.dueDate`),
    reconsider: strings(raw.reconsider, `${path}.reconsider`),
  };
}

function parseIntervention(value: unknown, path: string): Intervention {
  const raw = mapping(value, path);
  return {
    repository: text(raw.repository, `${path}.repository`),
    change: text(raw.change, `${path}.change`),
    atMs: instant(raw.at, `${path}.at`),
  };
}

function nullableNumber(value: unknown, path: string): number | null {
  return value === null ? null : number(value, path);
}

function nullableText(value: unknown, path: string): string | null {
  return value === null ? null : text(value, path);
}

function parseMeasures(value: unknown, path: string): WindowMeasures {
  const raw = mapping(value, path);
  return {
    conflictShare: nullableNumber(raw.conflictShare, `${path}.conflictShare`),
    validationWaitMinutes: nullableNumber(
      raw.validationWaitMinutes,
      `${path}.validationWaitMinutes`,
    ),
    completedWork: nullableNumber(raw.completedWork, `${path}.completedWork`),
    denominator: nullableText(raw.denominator, `${path}.denominator`),
  };
}

function parseAdmission(value: unknown, path: string): Admission {
  const raw = mapping(value, path);
  return {
    baseline: parseMeasures(raw.baseline, `${path}.baseline`),
    followUp: parseMeasures(raw.followUp, `${path}.followUp`),
  };
}

function parseObservation(value: unknown, path: string): Observation {
  const raw = mapping(value, path);
  const observation: Observation = {
    atMs: instant(raw.at, `${path}.at`),
    value: number(raw.value, `${path}.value`),
    source: pick(
      raw.source,
      `${path}.source`,
      ["live", "historical-replay"],
      "live or historical-replay",
    ),
  };
  const finding = optional(raw, "finding", (item, field) =>
    text(item, `${path}.${field}`),
  );
  if (finding !== undefined) observation.finding = finding;
  const recurrence = optional(raw, "recurrence", (item, field) =>
    boolean(item, `${path}.${field}`),
  );
  if (recurrence !== undefined) observation.recurrence = recurrence;
  return observation;
}

function parseFinding(value: unknown, path: string): Finding {
  const raw = mapping(value, path);
  return {
    id: text(raw.id, `${path}.id`),
    status: pick(
      raw.status,
      `${path}.status`,
      ["open", "closed"],
      "open or closed",
    ),
  };
}

function parseDelivery(value: unknown, path: string): DeliveryRecord {
  const raw = mapping(value, path);
  return {
    passed: boolean(raw.passed, `${path}.passed`),
    evidence: strings(raw.evidence, `${path}.evidence`),
  };
}

function parseReview(value: unknown, path: string): ReviewRecord {
  const raw = mapping(value, path);
  const review: ReviewRecord = {
    reviewer: text(raw.reviewer, `${path}.reviewer`),
    evidence: strings(raw.evidence, `${path}.evidence`),
  };
  if (raw.teams !== undefined)
    review.teams = parseTeams(raw.teams, `${path}.teams`);
  if (raw.recommendation !== undefined)
    review.recommendation = pick(
      raw.recommendation,
      `${path}.recommendation`,
      ["retain", "revisit", "revert"],
      "retain, revisit or revert",
    );
  return review;
}

function parseNoCheck(value: unknown, path: string): NoCheckOwed {
  const raw = mapping(value, path);
  return { reason: text(raw.reason, `${path}.reason`) };
}

/** Read a handoff record from JSON, naming the first malformed field. */
export function parseHandoff(value: unknown): Handoff {
  const raw = mapping(value, "handoff");
  if (raw.version !== 1) throw new HandoffRecordError("version must be 1");
  const handoff: Handoff = {
    version: 1,
    intervention: parseIntervention(raw.intervention, "intervention"),
  };
  const goal = optional(raw, "goal", parseGoal);
  if (goal !== undefined) handoff.goal = goal;
  const noCheckOwed = optional(raw, "noCheckOwed", parseNoCheck);
  if (noCheckOwed !== undefined) handoff.noCheckOwed = noCheckOwed;
  const admission = optional(raw, "admission", parseAdmission);
  if (admission !== undefined) handoff.admission = admission;
  const delivery = optional(raw, "delivery", parseDelivery);
  if (delivery !== undefined) handoff.delivery = delivery;
  if (raw.observations !== undefined)
    handoff.observations = list(raw.observations, "observations").map(
      (item, index) => parseObservation(item, `observations[${index}]`),
    );
  if (raw.findings !== undefined)
    handoff.findings = list(raw.findings, "findings").map((item, index) =>
      parseFinding(item, `findings[${index}]`),
    );
  const review = optional(raw, "review", parseReview);
  if (review !== undefined) handoff.review = review;
  return handoff;
}
