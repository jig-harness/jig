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
  decisions: listOf(DECISION_FIELDS),
  workspaces: Array.isArray,
  workspace: (value) =>
    value === undefined || value === null || isString(value),
};
