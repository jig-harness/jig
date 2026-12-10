/**
 * Pure validation and parsing of the hub's GitHub Issues world-view facts
 * (`assignedIssues`, `assignedLogins`, `issueStores`, and per-issue
 * `dispatchRow`) for `hub-github-tracker.ts`, mirroring `hub-forge-facts.ts`.
 */
import {
  ASSIGNED_ISSUES_FACT,
  ASSIGNED_LOGINS_FACT,
  DISPATCH_ROW_FACT,
  ISSUE_STORES_FACT,
} from "../../hub/core/world-github-issues.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import type { FacetStoreSeed } from "../../skills/do-item/scripts/lib/tracker/dispatch-source.ts";
import type { DispatchRawIssue } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { HubReads } from "./hub-forge.ts";
import type { HubHeld, HubHeldFact } from "./hub-tick.ts";

/** Whether `value` is a repository slug as the forge names it (`owner/name`). */
function isSlug(value: unknown): boolean {
  return typeof value === "string" && /^[\w.-]+\/[\w.-]+$/u.test(value);
}

const WEBHOOK_MUTABLE_FACTS = [
  "number",
  "title",
  "state",
  "body",
  "created",
  "labels",
  "assignees",
] as const;

export type HeldOutcome<T> = Outcome<T, "not-held" | "malformed">;

export interface ParsedRepoQueue {
  readonly assignedLogins: Readonly<Record<string, readonly number[]>>;
  readonly stores: FacetStoreSeed | null;
  readonly storesFailure?: {
    readonly code: "not-held" | "malformed";
    readonly reason: string;
  };
}

function positiveNumbers(value: unknown): number[] | null {
  return Array.isArray(value) &&
    value.every(
      (n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0,
    )
    ? (value as number[])
    : null;
}

function parseAssignedLogins(
  value: unknown,
): Record<string, readonly number[]> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, readonly number[]> = {};
  for (const [login, list] of Object.entries(value)) {
    const nums = positiveNumbers(list);
    if (nums === null) return null;
    out[login.toLowerCase()] = nums;
  }
  return out;
}

interface SeedOption {
  readonly id: string;
  readonly name: string;
}

interface SeedField {
  readonly id: string;
  readonly name: string;
  readonly dataType: string;
  readonly options: SeedOption[];
}

function seedType(item: unknown): HeldOutcome<SeedOption> {
  const type = isRecord(item) ? item : null;
  if (
    type === null ||
    typeof type.id !== "string" ||
    typeof type.name !== "string"
  )
    return failed(
      "malformed",
      "the hub's issueStores fact contains an unreadable issue type",
    );
  return ok({ id: type.id, name: type.name });
}

function seedOption(opt: unknown): HeldOutcome<SeedOption> {
  const option = isRecord(opt) ? opt : null;
  if (
    option === null ||
    typeof option.id !== "string" ||
    typeof option.name !== "string"
  )
    return failed(
      "malformed",
      "the hub's issueStores fact contains an unreadable field option",
    );
  return ok({ id: option.id, name: option.name });
}

function seedField(item: unknown): HeldOutcome<SeedField> {
  const field = isRecord(item) ? item : null;
  if (
    field === null ||
    typeof field.id !== "string" ||
    typeof field.name !== "string" ||
    typeof field.dataType !== "string" ||
    !Array.isArray(field.options)
  )
    return failed(
      "malformed",
      "the hub's issueStores fact contains an unreadable issue field",
    );
  const options: SeedOption[] = [];
  for (const opt of field.options) {
    const parsed = seedOption(opt);
    if (!parsed.ok) return parsed;
    options.push(parsed.value);
  }
  return ok({
    id: field.id,
    name: field.name,
    dataType: field.dataType,
    options,
  });
}

function parseStoreSeed(
  fact: HubHeldFact | undefined,
  minAt: number,
): HeldOutcome<FacetStoreSeed> {
  if (fact === undefined || fact.value === null)
    return failed(
      "not-held",
      "the hub holds no issueStores copy for this repository",
    );
  if (fact.confirmedAt === null || fact.confirmedAt < minAt)
    return failed(
      "not-held",
      "the hub's issueStores copy is stale or unconfirmed",
    );
  const value = isRecord(fact.value) ? fact.value : null;
  if (
    value === null ||
    typeof value.complete !== "boolean" ||
    !Array.isArray(value.types) ||
    !Array.isArray(value.fields)
  )
    return failed(
      "malformed",
      "the hub's issueStores fact does not read as issue types and fields",
    );
  if (value.complete !== true)
    return failed(
      "not-held",
      "the hub's issueStores copy is incomplete for this repository",
    );
  const types: SeedOption[] = [];
  for (const item of value.types) {
    const parsed = seedType(item);
    if (!parsed.ok) return parsed;
    types.push(parsed.value);
  }
  const fields: SeedField[] = [];
  for (const item of value.fields) {
    const parsed = seedField(item);
    if (!parsed.ok) return parsed;
    fields.push(parsed.value);
  }
  return ok({ types, fields });
}

function listingProblem(
  assigned: HubHeldFact,
  logins: HubHeldFact,
  minAt: number,
): HeldOutcome<never> | null {
  if (
    assigned.confirmedAt === null ||
    logins.confirmedAt === null ||
    assigned.confirmedAt !== logins.confirmedAt ||
    assigned.confirmedAt < minAt ||
    ((assigned.copiedAt !== undefined || logins.copiedAt !== undefined) &&
      (assigned.copiedAt == null ||
        logins.copiedAt == null ||
        assigned.copiedAt !== logins.copiedAt))
  )
    return failed(
      "not-held",
      "the hub's assigned GitHub Issues listing is stale or unconfirmed",
    );
  return null;
}

export function validateRepoQueue(
  held: HubHeld | null,
  issueRepo: string,
  nowMs: number,
  freshnessMs: number,
  hub: HubReads,
): HeldOutcome<ParsedRepoQueue> | null {
  const minAt = nowMs - freshnessMs;
  if (held === null) {
    const why = hub.unheld?.(issueRepo.toLowerCase(), "repo");
    return why === undefined
      ? null
      : failed(
          "not-held",
          `the hub holds no copy of ${issueRepo} inside its bound: ${why}`,
        );
  }
  if (held.confirmedAt === null || held.confirmedAt < minAt)
    return failed(
      "not-held",
      `the hub's copy of ${issueRepo} is outside its background bound`,
    );
  const assigned = held.facts[ASSIGNED_ISSUES_FACT];
  const logins = held.facts[ASSIGNED_LOGINS_FACT];
  if (
    assigned === undefined ||
    logins === undefined ||
    assigned.value === null ||
    logins.value === null
  )
    return failed(
      "not-held",
      "the hub holds no assigned GitHub Issues queue listing for this repository",
    );
  const listing = listingProblem(assigned, logins, minAt);
  if (listing !== null) return listing;
  if (positiveNumbers(assigned.value) === null)
    return failed(
      "malformed",
      "the hub's assignedIssues fact does not read as issue numbers",
    );
  const parsedLogins = parseAssignedLogins(logins.value);
  if (parsedLogins === null)
    return failed(
      "malformed",
      "the hub's assignedLogins fact does not read as a login index",
    );
  const parsedStores = parseStoreSeed(held.facts[ISSUE_STORES_FACT], minAt);
  return ok({
    assignedLogins: parsedLogins,
    stores: parsedStores.ok ? parsedStores.value : null,
    ...(parsedStores.ok
      ? {}
      : {
          storesFailure: {
            code: parsedStores.failure.code,
            reason: parsedStores.failure.reason,
          },
        }),
  });
}

export function parseIssueKey(
  key: string,
  homeRepo: string,
): { repository: string; number: number } | null {
  const trimmed = key.trim();
  const local = /^#([1-9]\d*)$/u.exec(trimmed);
  if (local !== null) {
    const number = Number(local[1]);
    return Number.isSafeInteger(number)
      ? { repository: homeRepo, number }
      : null;
  }
  const cross = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/u.exec(trimmed);
  if (cross !== null) {
    const number = Number(cross[2]);
    return Number.isSafeInteger(number)
      ? { repository: cross[1] as string, number }
      : null;
  }
  return null;
}

export function canonicalKey(
  returnedRepo: string,
  number: number,
  homeRepo: string,
): string {
  return returnedRepo.toLowerCase() === homeRepo.toLowerCase()
    ? `#${number}`
    : `${returnedRepo}#${number}`;
}

function issueHeldProblem(
  held: HubHeld,
  expectedNumber: number,
  minAt: number,
  requireOpen: boolean,
): HeldOutcome<never> | null {
  if (held.target !== `issue:${expectedNumber}`)
    return failed(
      "malformed",
      `the hub answered ${held.target} for issue #${expectedNumber}`,
    );
  if (held.confirmedAt === null || held.confirmedAt < minAt)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} is outside its bound`,
    );
  if (requireOpen && !held.open)
    return failed(
      "not-held",
      `the hub holds issue #${expectedNumber} as closed`,
    );
  return null;
}

function dispatchRowProblem(
  held: HubHeld,
  minAt: number,
  expectedNumber: number,
): HeldOutcome<HubHeldFact> {
  const rowFact = held.facts[DISPATCH_ROW_FACT];
  if (
    rowFact === undefined ||
    rowFact.confirmedAt === null ||
    rowFact.confirmedAt < minAt ||
    rowFact.confirmedAt !== held.confirmedAt
  )
    return failed(
      "not-held",
      `the hub holds no confirmed dispatch row for issue #${expectedNumber}`,
    );
  return ok(rowFact);
}

function newerDeliveryProblem(
  held: HubHeld,
  rowFact: HubHeldFact,
  expectedNumber: number,
): HeldOutcome<never> | null {
  for (const name of WEBHOOK_MUTABLE_FACTS) {
    const fact = held.facts[name];
    if (fact === undefined) continue;
    const copiedMismatch =
      (fact.copiedAt !== undefined || rowFact.copiedAt !== undefined) &&
      (fact.copiedAt == null ||
        rowFact.copiedAt == null ||
        fact.copiedAt > rowFact.copiedAt);
    if (
      (fact.version !== undefined &&
        rowFact.version !== undefined &&
        fact.version > rowFact.version) ||
      copiedMismatch ||
      fact.confirmedAt !== rowFact.confirmedAt
    )
      return failed(
        "not-held",
        `the hub's copy of issue #${expectedNumber} is behind a newer delivery`,
      );
  }
  return null;
}

function isOptionalString(value: unknown): boolean {
  return value === null || value === undefined || typeof value === "string";
}

function isOptionalIso(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && Number.isFinite(parseMs(value)))
  );
}

function isMilestone(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (isRecord(value) && typeof value.title === "string")
  );
}

function isParentNode(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (isRecord(value) &&
      typeof value.number === "number" &&
      Number.isSafeInteger(value.number) &&
      value.number > 0 &&
      typeof value.title === "string" &&
      isRecord(value.repository) &&
      isSlug(value.repository.nameWithOwner))
  );
}

function isIssueType(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (isRecord(value) && typeof value.name === "string")
  );
}

function rowFieldsProblem(
  row: Record<string, unknown>,
  expectedNumber: number,
): HeldOutcome<never> | null {
  if (
    typeof row.id !== "string" ||
    row.id === "" ||
    typeof row.title !== "string" ||
    !isOptionalString(row.body) ||
    !isOptionalString(row.url) ||
    !isOptionalString(row.stateReason) ||
    typeof row.createdAt !== "string" ||
    !Number.isFinite(parseMs(row.createdAt)) ||
    typeof row.updatedAt !== "string" ||
    !Number.isFinite(parseMs(row.updatedAt)) ||
    !isOptionalIso(row.closedAt) ||
    !isMilestone(row.milestone) ||
    !isParentNode(row.parent) ||
    !isIssueType(row.issueType)
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} lacks required fields`,
    );
  return null;
}

function checkLabels(
  row: Record<string, unknown>,
  expectedNumber: number,
): HeldOutcome<never> | null {
  const labels = isRecord(row.labels) ? row.labels : null;
  const info = isRecord(labels?.pageInfo) ? labels.pageInfo : null;
  if (
    !Array.isArray(labels?.nodes) ||
    typeof info?.hasNextPage !== "boolean" ||
    !labels.nodes.every((n) => isRecord(n) && typeof n.name === "string")
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} has malformed labels`,
    );
  if (info.hasNextPage !== false)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated labels`,
    );
  return null;
}

function checkState(
  row: Record<string, unknown>,
  requireOpen: boolean,
  expectedNumber: number,
): HeldOutcome<never> | null {
  if (
    requireOpen
      ? row.state !== "OPEN"
      : row.state !== "OPEN" && row.state !== "CLOSED"
  )
    return failed(
      "not-held",
      `the hub's dispatch row for issue #${expectedNumber} has an unexpected state`,
    );
  return null;
}

function checkAssignees(
  row: Record<string, unknown>,
  options: { readonly requireLogin?: string },
  expectedNumber: number,
): HeldOutcome<never> | null {
  const assignees = isRecord(row.assignees) ? row.assignees : null;
  const info = isRecord(assignees?.pageInfo) ? assignees.pageInfo : null;
  if (
    !Array.isArray(assignees?.nodes) ||
    info?.hasNextPage !== false ||
    !assignees.nodes.every(
      (n) =>
        isRecord(n) &&
        typeof n.id === "string" &&
        n.id !== "" &&
        typeof n.login === "string",
    )
  )
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated or unreadable assignees`,
    );
  if (options.requireLogin !== undefined) {
    const target = options.requireLogin.toLowerCase();
    const hasLogin = assignees.nodes.some(
      (n) =>
        isRecord(n) &&
        typeof n.login === "string" &&
        n.login.toLowerCase() === target,
    );
    if (!hasLogin)
      return failed(
        "not-held",
        `the hub's copy of issue #${expectedNumber} is no longer assigned to ${options.requireLogin}`,
      );
  }
  return null;
}

function checkSubIssues(
  row: Record<string, unknown>,
  expectedNumber: number,
): HeldOutcome<never> | null {
  const subIssues = isRecord(row.subIssues) ? row.subIssues : null;
  const info = isRecord(subIssues?.pageInfo) ? subIssues.pageInfo : null;
  if (info?.hasNextPage === true)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated sub-issues`,
    );
  if (
    !Array.isArray(subIssues?.nodes) ||
    info?.hasNextPage !== false ||
    !subIssues.nodes.every((n) => isRecord(n) && typeof n.state === "string")
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} has malformed sub-issues`,
    );
  return null;
}

function checkFieldValues(
  row: Record<string, unknown>,
  expectedNumber: number,
): HeldOutcome<never> | null {
  const fieldValues = row.issueFieldValues;
  const valuesConn = isRecord(fieldValues) ? fieldValues : null;
  const info = isRecord(valuesConn?.pageInfo) ? valuesConn.pageInfo : null;
  if (info?.hasNextPage === true)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated issue field values`,
    );
  if (
    !Array.isArray(valuesConn?.nodes) ||
    info?.hasNextPage !== false ||
    !valuesConn.nodes.every((n) => isRecord(n) && typeof n.id === "string")
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} has malformed issue field values`,
    );
  return null;
}

function checkLinks(
  row: Record<string, unknown>,
  name: "blockedBy" | "blocking",
  expectedNumber: number,
): HeldOutcome<never> | null {
  const conn = isRecord(row[name]) ? row[name] : null;
  const info = isRecord(conn?.pageInfo) ? conn.pageInfo : null;
  if (info?.hasNextPage === true)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated ${name} links`,
    );
  if (
    !Array.isArray(conn?.nodes) ||
    info?.hasNextPage !== false ||
    !conn.nodes.every(
      (n) =>
        isRecord(n) &&
        typeof n.number === "number" &&
        Number.isSafeInteger(n.number) &&
        n.number > 0 &&
        isRecord(n.repository) &&
        isSlug(n.repository.nameWithOwner),
    )
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} has malformed ${name} links`,
    );
  return null;
}

function checkIssueLinks(
  row: Record<string, unknown>,
  expectedNumber: number,
): HeldOutcome<never> | null {
  for (const name of ["blockedBy", "blocking"] as const) {
    const links = checkLinks(row, name, expectedNumber);
    if (links !== null) return links;
  }
  return null;
}

export function validateHubIssue(
  held: HubHeld,
  expectedRepo: string,
  expectedNumber: number,
  homeRepo: string,
  nowMs: number,
  freshnessMs: number,
  options: { readonly requireOpen: boolean; readonly requireLogin?: string },
): HeldOutcome<DispatchRawIssue> {
  const minAt = nowMs - freshnessMs;
  const heldProblem = issueHeldProblem(
    held,
    expectedNumber,
    minAt,
    options.requireOpen,
  );
  if (heldProblem !== null) return heldProblem;
  const rowFactOutcome = dispatchRowProblem(held, minAt, expectedNumber);
  if (!rowFactOutcome.ok) return rowFactOutcome;
  const rowFact = rowFactOutcome.value;
  const deliveryProblem = newerDeliveryProblem(held, rowFact, expectedNumber);
  if (deliveryProblem !== null) return deliveryProblem;
  const row = rowFact.value;
  if (!isRecord(row))
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} is not an object`,
    );
  const returnedRepo = isRecord(row.repository)
    ? row.repository.nameWithOwner
    : null;
  if (
    row.number !== expectedNumber ||
    typeof returnedRepo !== "string" ||
    returnedRepo.toLowerCase() !== expectedRepo.toLowerCase()
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} names another issue`,
    );
  const fields = rowFieldsProblem(row, expectedNumber);
  if (fields !== null) return fields;
  const labels = checkLabels(row, expectedNumber);
  if (labels !== null) return labels;
  const state = checkState(row, options.requireOpen, expectedNumber);
  if (state !== null) return state;
  const assignees = checkAssignees(row, options, expectedNumber);
  if (assignees !== null) return assignees;
  const subIssues = checkSubIssues(row, expectedNumber);
  if (subIssues !== null) return subIssues;
  const values = checkFieldValues(row, expectedNumber);
  if (values !== null) return values;
  const links = checkIssueLinks(row, expectedNumber);
  if (links !== null) return links;
  return ok({
    identifier: canonicalKey(returnedRepo, expectedNumber, homeRepo),
    value: row,
  });
}
