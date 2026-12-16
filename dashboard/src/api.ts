/**
 * The page's edge to its server: one read per route. Each turns whatever
 * happened into a value of one closed union, so a failure is something the page
 * shows rather than something it catches: the server gone, the token refused, a
 * coded failure, or the answer.
 */
import { isRecord } from "../../plugin/shared/guards.ts";
import { CAPACITY_SCHEMA } from "../../plugin/shared/capacity/snapshot.ts";
import { isSpan, isTime, isZone } from "../../plugin/shared/time-guards.ts";
import type {
  DashboardCapacity,
  RowsAnswer,
  StateAnswer,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";

/** A read that gave no answer. */
export type ReadFailure =
  /** The fetch itself failed: nothing answered. */
  | { kind: "gone" }
  /** The server refused the token. */
  | { kind: "refused"; reason: string }
  /** The server answered with a coded failure. */
  | { kind: "failed"; code: string; reason: string };

export type ReadResult<T> = { kind: "answer"; value: T } | ReadFailure;

/**
 * TanStack Query reads a rejected promise as its failed state, so `answerOf` is
 * the one place a failure value crosses into a rejection, carrying the value
 * through this class. Nothing else in the page throws for a failed read.
 */
export class ReadRejected extends Error {
  override name = "ReadRejected";
  readonly failure: ReadFailure;
  constructor(failure: ReadFailure) {
    super(`the read failed: ${failure.kind}`);
    this.failure = failure;
  }
}

/** A result's answer, or the rejection TanStack Query reads as failed. */
export function answerOf<T>(result: ReadResult<T>): T {
  if (result.kind === "answer") return result.value;
  throw new ReadRejected(result);
}

const UNREADABLE: ReadFailure = {
  kind: "failed",
  code: "answer-unreadable",
  reason: "the server's answer is not in a form this page reads",
};

function isCodedFailure(
  body: unknown,
): body is { ok: false; failure: { code: string; reason: string } } {
  if (typeof body !== "object" || body === null) return false;
  if (!("ok" in body) || body.ok !== false || !("failure" in body))
    return false;
  const failure = body.failure;
  return (
    typeof failure === "object" &&
    failure !== null &&
    "code" in failure &&
    typeof failure.code === "string" &&
    "reason" in failure &&
    typeof failure.reason === "string"
  );
}

/** The value an `ok` answer carries; `undefined` when the body is not one. */
function okValue(body: unknown): unknown {
  return typeof body === "object" &&
    body !== null &&
    "ok" in body &&
    body.ok === true &&
    "value" in body
    ? body.value
    : undefined;
}

function areRecords(value: unknown): boolean {
  return Array.isArray(value) && value.every(isRecord);
}

/** A line the page can lay out: the sections it walks are arrays of records, and the times it formats read. */
function isLine(value: unknown): boolean {
  if (value === null) return true;
  return (
    isRecord(value) &&
    typeof value.runId === "string" &&
    isTime(value.startedAt) &&
    isTime(value.finishedAt) &&
    isSpan(value.startedAt, value.intervalMs) &&
    isSpan(value.startedAt, value.longestTickMs) &&
    isSpan(
      value.startedAt,
      (value.intervalMs as number) + (value.longestTickMs as number),
    ) &&
    ["accounts", "sessions", "needs", "queue", "repos"].every((section) =>
      areRecords(value[section]),
    ) &&
    (["sessions", "needs", "queue"] as const).every((section) =>
      (value[section] as Array<Record<string, unknown>>).every(
        (entry) => entry.url === null || typeof entry.url === "string",
      ),
    ) &&
    (value.needs as Array<Record<string, unknown>>).every(
      (need) => isTime(need.since) && Array.isArray(need.decisions),
    ) &&
    (value.sessions as Array<Record<string, unknown>>).every((session) =>
      isTime(session.createdAt),
    )
  );
}

export function isStateAnswer(value: unknown): value is StateAnswer {
  return (
    isRecord(value) &&
    isTime(value.now) &&
    isZone(value.timeZone) &&
    typeof value.schema === "number" &&
    "line" in value &&
    isLine(value.line) &&
    (value.local === undefined ||
      value.local === null ||
      (isRecord(value.local) &&
        isRecord(value.local.load) &&
        isTime(value.local.load.readAt) &&
        Array.isArray(value.local.runs)))
  );
}

export function isRowsAnswer(value: unknown): value is RowsAnswer {
  return (
    isRecord(value) &&
    typeof value.window === "string" &&
    isTime(value.from) &&
    isTime(value.to) &&
    areRecords(value.rows) &&
    areRecords(value.recurring) &&
    isRecord(value.counts) &&
    Object.values(value.counts).every((n) => typeof n === "number") &&
    typeof value.total === "number" &&
    typeof value.truncated === "boolean" &&
    isRecord(value.options) &&
    ["repo", "stage", "account", "class"].every((field) =>
      Array.isArray((value.options as Record<string, unknown>)[field]),
    )
  );
}

function count(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function counts(value: unknown, fields: string[], nullable = false): boolean {
  return (
    isRecord(value) &&
    fields.every(
      (field) => count(value[field]) || (nullable && value[field] === null),
    )
  );
}

function stageUsage(value: unknown): boolean {
  const anatomy = [
    "uncached",
    "cacheWrite",
    "cacheRead",
    "output",
    "reasoning",
  ];
  return (
    isRecord(value) &&
    typeof value.stage === "string" &&
    (value.launches === null || count(value.launches)) &&
    counts(value, ["sessions", "launchesWithoutUsage"]) &&
    counts(value.tokens, anatomy) &&
    Array.isArray(value.models) &&
    value.models.every(
      (model) =>
        isRecord(model) &&
        typeof model.model === "string" &&
        counts(model.tokens, anatomy),
    )
  );
}

function workerSpend(value: unknown): boolean {
  return (
    isRecord(value) &&
    counts(value, ["briefs", "pricedBriefs"]) &&
    counts(value, ["costMicros"], true) &&
    counts(value.usage, ["partial", "unavailable"]) &&
    counts(value.tokens, ["input", "cacheWrite", "cacheRead", "output"], true)
  );
}

function workerUsage(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    isRecord(value) &&
    (value.telemetry === "unreadable" ||
      (value.telemetry === "read" &&
        count(value.recordsLeftOut) &&
        workerSpend(value.total) &&
        Array.isArray(value.roles) &&
        value.roles.every(
          (r) => isRecord(r) && typeof r.role === "string" && workerSpend(r),
        ) &&
        Array.isArray(value.models) &&
        value.models.every(
          (m) =>
            isRecord(m) &&
            typeof m.model === "string" &&
            (m.account === null || typeof m.account === "string") &&
            (m.provider === null || typeof m.provider === "string") &&
            workerSpend(m),
        )))
  );
}

function validDispatchCost(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    isRecord(value) &&
    count(value.pricedRuns) &&
    Number.isSafeInteger(value.pricedRuns) &&
    (value.costMicros === null || count(value.costMicros))
  );
}

function isCapacityAnswer(value: unknown): value is DashboardCapacity {
  return (
    isRecord(value) &&
    value.schema === CAPACITY_SCHEMA &&
    isTime(value.generatedAt) &&
    isRecord(value.window) &&
    isTime(value.window.since) &&
    isTime(value.window.until) &&
    count(value.window.days) &&
    counts(value.unread, ["sessionFiles", "launchRecords"]) &&
    Array.isArray(value.stages) &&
    value.stages.every(stageUsage) &&
    validDispatchCost(value.dispatchCost) &&
    workerUsage(value.workers)
  );
}

/** What a response's status and body mean, once the body has been read. */
export function resultOf<T>(
  status: number,
  body: unknown,
  reads: (value: unknown) => value is T,
): ReadResult<T> {
  if (isCodedFailure(body))
    return status === 403 && body.failure.code === "token-refused"
      ? { kind: "refused", reason: body.failure.reason }
      : {
          kind: "failed",
          code: body.failure.code,
          reason: body.failure.reason,
        };
  const value = okValue(body);
  return reads(value) ? { kind: "answer", value } : UNREADABLE;
}

/** How long one read may take, its body included. */
const READ_DEADLINE_MS = 15_000;

async function read<T>(
  url: string,
  reads: (value: unknown) => value is T,
  signal?: AbortSignal,
  deadlineMs = READ_DEADLINE_MS,
): Promise<ReadResult<T>> {
  const deadline = AbortSignal.timeout(deadlineMs);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal:
        signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
    });
    return resultOf(response.status, await response.json(), reads);
  } catch (cause) {
    // A body that is not JSON was answered and cannot be read; anything else is
    // the connection ending, or the deadline passing, before an answer arrived.
    return cause instanceof SyntaxError ? UNREADABLE : { kind: "gone" };
  }
}

/** `GET /capacity` allows for the server's deadline on reading local telemetry. */
export function readCapacity(
  token: string,
  signal?: AbortSignal,
): Promise<ReadResult<DashboardCapacity>> {
  return read(
    `/capacity?token=${encodeURIComponent(token)}`,
    isCapacityAnswer,
    signal,
    25_000,
  );
}

/** `GET /changes` long-poll wake answer on hub-backed dashboards. */
export interface ChangesAnswer {
  changed: boolean;
  reset: boolean;
  cursor: string;
}

export function isChangesAnswer(value: unknown): value is ChangesAnswer {
  return (
    isRecord(value) &&
    typeof value.changed === "boolean" &&
    typeof value.reset === "boolean" &&
    typeof value.cursor === "string"
  );
}

/** `GET /state`. */
export function readState(
  token: string,
  signal?: AbortSignal,
): Promise<ReadResult<StateAnswer>> {
  return read(
    `/state?token=${encodeURIComponent(token)}`,
    isStateAnswer,
    signal,
  );
}

/** `GET /changes`: long-poll until a hub world/report change arrives or `waitMs` elapses. */
export function readChanges(
  token: string,
  since: string,
  waitMs = 25_000,
  signal?: AbortSignal,
): Promise<ReadResult<ChangesAnswer>> {
  return read(
    `/changes?token=${encodeURIComponent(token)}&since=${encodeURIComponent(since)}&waitMs=${encodeURIComponent(String(waitMs))}`,
    isChangesAnswer,
    signal,
    waitMs + READ_DEADLINE_MS,
  );
}

/** `GET /rows`, for a filter already written as a query. */
export function readRows(
  token: string,
  query: string,
  signal?: AbortSignal,
): Promise<ReadResult<RowsAnswer>> {
  return read(
    `/rows?token=${encodeURIComponent(token)}&${query}`,
    isRowsAnswer,
    signal,
  );
}

/** Where the receipt of tick `runId` is served: the server answers a newer tick's with a refusal that says so. */
export function receiptUrl(token: string, runId: string): string {
  return `/receipt?token=${encodeURIComponent(token)}&run=${encodeURIComponent(runId)}`;
}
