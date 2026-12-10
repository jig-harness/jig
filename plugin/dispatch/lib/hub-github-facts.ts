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
  if (
    !isRecord(fact.value) ||
    typeof fact.value.complete !== "boolean" ||
    !Array.isArray(fact.value.types) ||
    !Array.isArray(fact.value.fields)
  )
    return failed(
      "malformed",
      "the hub's issueStores fact does not read as issue types and fields",
    );
  if (fact.value.complete !== true)
    return failed(
      "not-held",
      "the hub's issueStores copy is incomplete for this repository",
    );
  const types: Array<{ id: string; name: string }> = [];
  for (const item of fact.value.types) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.name !== "string"
    )
      return failed(
        "malformed",
        "the hub's issueStores fact contains an unreadable issue type",
      );
    types.push({ id: item.id, name: item.name });
  }
  const fields: Array<{
    id: string;
    name: string;
    dataType: string;
    options: Array<{ id: string; name: string }>;
  }> = [];
  for (const item of fact.value.fields) {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.dataType !== "string" ||
      !Array.isArray(item.options)
    )
      return failed(
        "malformed",
        "the hub's issueStores fact contains an unreadable issue field",
      );
    const options: Array<{ id: string; name: string }> = [];
    for (const opt of item.options) {
      if (
        !isRecord(opt) ||
        typeof opt.id !== "string" ||
        typeof opt.name !== "string"
      )
        return failed(
          "malformed",
          "the hub's issueStores fact contains an unreadable field option",
        );
      options.push({ id: opt.id, name: opt.name });
    }
    fields.push({
      id: item.id,
      name: item.name,
      dataType: item.dataType,
      options,
    });
  }
  return ok({ types, fields });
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

export function validateHubIssue(
  held: HubHeld,
  expectedRepo: string,
  expectedNumber: number,
  homeRepo: string,
  nowMs: number,
  freshnessMs: number,
  options: { readonly requireOpen: boolean; readonly requireLogin?: string },
): HeldOutcome<DispatchRawIssue> {
  if (held.target !== `issue:${expectedNumber}`)
    return failed(
      "malformed",
      `the hub answered ${held.target} for issue #${expectedNumber}`,
    );
  const minAt = nowMs - freshnessMs;
  if (held.confirmedAt === null || held.confirmedAt < minAt)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} is outside its bound`,
    );
  if (options.requireOpen && !held.open)
    return failed(
      "not-held",
      `the hub holds issue #${expectedNumber} as closed`,
    );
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
  const optStrOk = (v: unknown) =>
    v === null || v === undefined || typeof v === "string";
  const optIsoOk = (v: unknown) =>
    v === null ||
    v === undefined ||
    (typeof v === "string" && Number.isFinite(parseMs(v)));
  const milestoneOk =
    row.milestone === null ||
    row.milestone === undefined ||
    (isRecord(row.milestone) && typeof row.milestone.title === "string");
  const parentOk =
    row.parent === null ||
    row.parent === undefined ||
    (isRecord(row.parent) &&
      typeof row.parent.number === "number" &&
      Number.isSafeInteger(row.parent.number) &&
      row.parent.number > 0 &&
      typeof row.parent.title === "string" &&
      isRecord(row.parent.repository) &&
      isSlug(row.parent.repository.nameWithOwner));
  const issueTypeOk =
    row.issueType === null ||
    row.issueType === undefined ||
    (isRecord(row.issueType) && typeof row.issueType.name === "string");
  if (
    typeof row.id !== "string" ||
    row.id === "" ||
    typeof row.title !== "string" ||
    !optStrOk(row.body) ||
    !optStrOk(row.url) ||
    !optStrOk(row.stateReason) ||
    typeof row.createdAt !== "string" ||
    !Number.isFinite(parseMs(row.createdAt)) ||
    typeof row.updatedAt !== "string" ||
    !Number.isFinite(parseMs(row.updatedAt)) ||
    !optIsoOk(row.closedAt) ||
    !milestoneOk ||
    !parentOk ||
    !issueTypeOk
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} lacks required fields`,
    );
  const labels = isRecord(row.labels) ? row.labels : null;
  const labelsInfo = isRecord(labels?.pageInfo) ? labels.pageInfo : null;
  if (
    !Array.isArray(labels?.nodes) ||
    typeof labelsInfo?.hasNextPage !== "boolean" ||
    !labels.nodes.every((n) => isRecord(n) && typeof n.name === "string")
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} has malformed labels`,
    );
  if (labelsInfo?.hasNextPage !== false)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated labels`,
    );
  if (
    options.requireOpen
      ? row.state !== "OPEN"
      : row.state !== "OPEN" && row.state !== "CLOSED"
  )
    return failed(
      "not-held",
      `the hub's dispatch row for issue #${expectedNumber} has an unexpected state`,
    );
  const assignees = isRecord(row.assignees) ? row.assignees : null;
  const assigneesInfo = isRecord(assignees?.pageInfo)
    ? assignees.pageInfo
    : null;
  if (
    !Array.isArray(assignees?.nodes) ||
    assigneesInfo?.hasNextPage !== false ||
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
  const subIssues = isRecord(row.subIssues) ? row.subIssues : null;
  const subInfo = isRecord(subIssues?.pageInfo) ? subIssues.pageInfo : null;
  if (subInfo?.hasNextPage === true)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated sub-issues`,
    );
  if (
    !Array.isArray(subIssues?.nodes) ||
    subInfo?.hasNextPage !== false ||
    !subIssues.nodes.every((n) => isRecord(n) && typeof n.state === "string")
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} has malformed sub-issues`,
    );
  const fieldValues = row.issueFieldValues;
  const valuesConn = isRecord(fieldValues) ? fieldValues : null;
  const valuesInfo = isRecord(valuesConn?.pageInfo)
    ? valuesConn.pageInfo
    : null;
  if (valuesInfo?.hasNextPage === true)
    return failed(
      "not-held",
      `the hub's copy of issue #${expectedNumber} has truncated issue field values`,
    );
  if (
    !Array.isArray(valuesConn?.nodes) ||
    valuesInfo?.hasNextPage !== false ||
    !valuesConn.nodes.every((n) => isRecord(n) && typeof n.id === "string")
  )
    return failed(
      "malformed",
      `the hub's dispatch row for issue #${expectedNumber} has malformed issue field values`,
    );
  for (const name of ["blockedBy", "blocking"] as const) {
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
  }
  return ok({
    identifier: canonicalKey(returnedRepo, expectedNumber, homeRepo),
    value: row,
  });
}
