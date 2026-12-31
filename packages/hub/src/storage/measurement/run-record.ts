// Scope: one kept row for the runs of each attempt. The report of a run goes
// after 28 days, and with it the tokens and minutes that nothing else holds. So
// the decision that stores a report also writes what only the report knows into
// a row that stays. What the Hub keeps for good elsewhere, such as the route and
// the purpose of the run, is found by the same attempt and not copied. A count
// that nobody stated is left out or null, never zero.
import { sql } from "drizzle-orm/sql";
import { byCodeUnit } from "../../core/source-bindings/checkpoint.ts";
import { first, HubStorageError, type Queries } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import type { Boundary } from "./boundary.ts";
import { measurementPurges, pullPurges } from "./erased.ts";
import {
  coveredBy,
  endedWithPull,
  isNames,
  repositoriesNow,
} from "./kept-names.ts";
import {
  countedAt,
  countedOrder,
  countedSql,
  digestOf,
  type Evidence,
  fields,
  nonNegative,
  readEvidence,
} from "./model.ts";
import { keptAfter } from "./periods.ts";
import { type TokenLine, tokenLines } from "./run-parts.ts";
import { keptModel, keptStage } from "./run-words.ts";
import { isDisputed } from "./samples.ts";

/** Its binding lists the repositories of the work when it was reported. */
export const RUN_RECORD = "run-record";
/** An attempt has two reports. A host that names ever new runs adds no more. */
const MAX_REPORTS = 8;

/** A sum that no stored number can hold. It is not known, and this is why. */
const TOO_LARGE = "too-large";
/** Null when a part of it was not stated. */
type Count = number | null | typeof TOO_LARGE;
/** Input, output, read from the cache, written to it, reasoning. Reasoning is a
 * part of the output. */
const COUNTS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const satisfies readonly (keyof TokenLine)[];

/** What one report said of its run. */
export interface KeptReport {
  /** Both may count the same run. */
  readonly kind: "proposal" | "terminal";
  /** Tells the runs of one attempt apart. The attempt's own is 1. */
  readonly run?: number;
  /** When the run ended, or when the Hub heard of it if that was earlier: a
   * host whose clock is ahead names a time that no purge covers. */
  readonly atMs: number;
  readonly outcome?: string;
  readonly stage?: string;
  readonly billing?: string;
  /** Left out when the report covers the whole run. */
  readonly coverage?: string;
  readonly durationMs?: number;
  readonly calls?: number;
  readonly tokens?: Readonly<Record<string, readonly Count[]>>;
  /** The part of all cache writes that is kept for longer, as one sum. */
  readonly longCacheWriteTokens?: number;
  /** Another statement contradicts this one, which is the first that the Hub
   * heard, or a later one because the first was gone. */
  readonly disputed?: "first" | "later";
}

interface RunRecord {
  readonly version: 1;
  readonly reports: readonly KeptReport[];
  /** There were more reports than the row takes. */
  readonly more?: true;
  /** An earlier row could not be read. */
  readonly lost?: true;
  /** The work was also about a repository that nobody could name. */
  readonly isPartial?: true;
  /** The repositories, when they are too many for the binding. */
  readonly repositories?: readonly string[];
}

type Line = Pick<TokenLine, "model"> & {
  readonly [count in (typeof COUNTS)[number]]?: number | null | undefined;
};

function sumOf(counts: readonly (number | null)[]): Count {
  let sum = 0;
  for (const count of counts) {
    if (count === null || !Number.isInteger(count) || count < 0) return null;
    sum += count;
  }
  return Number.isSafeInteger(sum) ? sum : TOO_LARGE;
}

const byModel = (lines: readonly Line[]) =>
  Object.fromEntries(
    [...Map.groupBy(lines, ({ model }) => keptModel(model))].map(
      ([model, own]) => [
        model,
        COUNTS.map((name) => sumOf(own.map((line) => line[name] ?? null))),
      ],
    ),
  );

/** The parts that were stated. */
const stated = (parts: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(parts).filter(
      ([, value]) => value !== undefined && value !== null,
    ),
  );
const word = (value: unknown) =>
  typeof value === "string" && value !== "unknown" ? value : undefined;

/** The number of a run inside its attempt. A host names the run of an attempt by
 * its lease, which this number does not lead to. Any other name always gets the
 * same number, in whatever order the reports come: 52 bits of its digest, which
 * is what a stored number holds. */
const runNumber = (runId: string | null, leaseId: string | undefined) =>
  runId === null
    ? undefined
    : runId === `run:${leaseId}`
      ? 1
      : 2 + Number.parseInt(digestOf(runId).slice(-13), 16);

type Reported = Pick<
  Evidence,
  "runId" | "occurredAtMs" | "observedAtMs" | "coverage" | "details"
>;

/** What a stored report says of its run. */
export function statementOf(
  report: Reported,
  lines: readonly Line[],
  leaseId: string | undefined,
): KeptReport {
  const { details, coverage, runId, observedAtMs } = report;
  const run = fields(details.run);
  const usage = fields(details.usage);
  const kind = details.resultKind;
  if (kind !== "proposal" && kind !== "terminal")
    throw new HubStorageError("invalid-database", "invalid stored report");
  return {
    kind,
    atMs: Math.min(countedAt(report), observedAtMs),
    ...stated({
      run: runNumber(runId, leaseId),
      outcome: word(details.outcome),
      stage: keptStage(run?.stage),
      billing: word(run?.billingClass),
      coverage: coverage === "complete" ? undefined : coverage,
      durationMs: nonNegative(fields(details.execution)?.durationMs),
      calls: nonNegative(usage?.modelCalls),
      longCacheWriteTokens: nonNegative(usage?.longCacheWriteTokens),
      tokens: lines.length > 0 ? byModel(lines) : undefined,
      disputed: isDisputed(report) ? "later" : undefined,
    }),
  };
}

const isCount = (value: unknown) => nonNegative(value) !== null;
const isText = (value: unknown) => typeof value === "string";
const isMark = (value: unknown) => value === true;
const isTokens = (value: unknown) => {
  const models = fields(value);
  return (
    models !== undefined &&
    Object.values(models).every(
      (counts) =>
        Array.isArray(counts) &&
        counts.length === COUNTS.length &&
        counts.every(
          (count) => count === null || count === TOO_LARGE || isCount(count),
        ),
    )
  );
};

type Form = Readonly<Record<string, (value: unknown) => boolean>>;
/** The fields that an entry and a row may leave out. */
const ENTRY: Form = {
  run: isCount,
  outcome: isText,
  stage: isText,
  billing: isText,
  coverage: isText,
  durationMs: isCount,
  calls: isCount,
  longCacheWriteTokens: isCount,
  tokens: isTokens,
  disputed: (value) => value === "first" || value === "later",
};
const RECORD: Form = {
  more: isMark,
  lost: isMark,
  isPartial: isMark,
  repositories: isNames,
};
const fits = (value: Readonly<Record<string, unknown>>, form: Form) =>
  Object.entries(form).every(
    ([name, isRight]) => !Object.hasOwn(value, name) || isRight(value[name]),
  );

const isEntry = (value: unknown) => {
  const entry = fields(value);
  return (
    entry !== undefined &&
    (entry.kind === "terminal" || entry.kind === "proposal") &&
    isCount(entry.atMs) &&
    fits(entry, ENTRY)
  );
};

/** What is read, or undefined where a stored row is damaged. */
function readable<Value>(read: () => Value): Value | undefined {
  try {
    return read();
  } catch (error) {
    if (
      error instanceof HubStorageError &&
      (error.code === "invalid-database" || error.code === "invalid-input")
    )
      return undefined;
    throw error;
  }
}

/** The kept row and the repositories it names, or undefined when any part of it
 * cannot be read, or cannot be written again as it is. */
export function runRecordIn({
  binding,
  body,
}: {
  readonly binding: string;
  readonly body: string;
}) {
  const names = parseStoredJson(binding);
  const record = fields(parseStoredJson(body));
  if (
    !isNames(names) ||
    record?.version !== 1 ||
    !Array.isArray(record.reports) ||
    !record.reports.every(isEntry) ||
    !fits(record, RECORD) ||
    readable(() => canonicalJson(record)) === undefined
  )
    return undefined;
  const { repositories = [], ...kept } = record as unknown as RunRecord;
  return { record: kept as RunRecord, names: [...names, ...repositories] };
}

const sameRun = (one: KeptReport, other: KeptReport) =>
  one.kind === other.kind && one.run === other.run;

/** Whether two statements say the same of a run. The same report may be heard
 * of again later, so the time alone makes no difference. */
const saysSame = (one: KeptReport, other: KeptReport) => {
  const said = ({ disputed: _mark, atMs: _at, ...own }: KeptReport) =>
    canonicalJson(own);
  return said(one) === said(other);
};

/** The row with what was said of one run, in the order in which it was heard.
 * The first statement stands, and any other only marks it. What the row holds
 * already came before all of these, unless it is a later one among them. */
function withRun(
  record: RunRecord,
  statements: readonly [KeptReport, ...KeptReport[]],
): RunRecord {
  const [earliest] = statements;
  const others = record.reports.filter((one) => !sameRun(one, earliest));
  const known = record.reports.find((one) => sameRun(one, earliest));
  if (others.length >= MAX_REPORTS) return { ...record, more: true };
  const held = known ?? earliest;
  const isAmongThem =
    held.disputed === "later" &&
    statements.slice(1).some((one) => saysSame(one, held));
  const { disputed, ...stands } = isAmongThem ? earliest : held;
  const isContradicted =
    held.disputed !== undefined ||
    statements.some((one) => one.disputed || !saysSame(one, stands));
  const entry: KeptReport = isContradicted
    ? { ...stands, disputed: disputed === "later" ? "later" : "first" }
    : stands;
  const keyOf = ({ kind, run = 0 }: KeptReport) =>
    `${kind} ${String(run).padStart(16, "0")}`;
  return {
    ...record,
    reports: [...others, entry].sort((a, b) => byCodeUnit(keyOf(a), keyOf(b))),
  };
}

/** How long the binding may be. It is part of an index, and PostgreSQL refuses
 * an entry of one above 2,704 bytes. */
export const MAX_BINDING = 1_000;

interface Attempt {
  readonly workId: string;
  readonly attempt: number;
}

/** Keep what was said of one run, in the decision that stored it. No state of
 * the row refuses the report. A run that ended too long ago leaves nothing, and a
 * row of one that upkeep has yet to remove counts as gone. False when nothing was
 * written. */
export function keepRunRecord(
  tx: Queries,
  { workId, attempt }: Attempt,
  statements: readonly KeptReport[],
  /** Of the work at each statement, empty when not all of it is known. */
  boundaries: readonly Boundary[],
  nowMs: number,
): boolean {
  const after = keptAfter(nowMs);
  const row = first<{ body: string; binding: string }>(
    tx,
    sql`SELECT body,binding FROM event_record
      WHERE p='work' AND family=${RUN_RECORD} AND entity=${workId} AND revision=${attempt}
        AND occurred_ms>${after}`,
  );
  const held = row && runRecordIn(row);
  const isPurged =
    measurementPurges(tx).length > 0 || pullPurges(tx).length > 0;
  const isKnown = boundaries.every((boundary) => boundary.length > 0);
  const now = isKnown && !isPurged ? [] : repositoriesNow(tx, [workId])(workId);
  const named = [...(held?.names ?? []), ...boundaries.flat()];
  const covered = coveredBy(tx);
  const ended = endedWithPull(tx, [workId]);
  const [earliest, ...later] = statements.filter(
    ({ atMs }) =>
      atMs > after &&
      (!isPurged ||
        (!covered([...named, ...now], atMs) && !ended(workId, atMs, attempt))),
  );
  if (!earliest) return false;
  const record = withRun(
    {
      ...(held?.record ?? { version: 1, reports: [] }),
      ...(row && !held ? { lost: true } : {}),
      ...(isKnown ? {} : { isPartial: true }),
    },
    [earliest, ...later],
  );
  const names = [...new Set(isKnown ? named : [...named, ...now])].sort(
    byCodeUnit,
  );
  const listed = canonicalJson(names);
  const isShort = Buffer.byteLength(listed) <= MAX_BINDING;
  const binding = isShort ? listed : "[]";
  const body = canonicalJson(
    isShort ? record : { ...record, repositories: names },
  );
  if (row?.body === body && row.binding === binding) return false;
  const atMs = Math.max(...record.reports.map((report) => report.atMs));
  tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    VALUES ('work',${RUN_RECORD},${workId},${attempt},${binding},${atMs},${body})
    ON CONFLICT(p,family,entity,revision) DO UPDATE SET binding=excluded.binding,
      occurred_ms=excluded.occurred_ms,body=excluded.body`);
  return true;
}

/** How many stored reports one decision looks at. Each asks for its work. */
const PAGE = 25;

type Position = readonly [number, string, string, number];

/** The last report that was looked at, or null after all of them. By the
 * connection that decides, so a Hub that starts again looks once more. */
const looked = new WeakMap<Queries, Position | null>();

const attemptKey = (workId: string, attempt: unknown) => `${attempt} ${workId}`;

/** The kept rows and the leases of the attempts that these reports are about. */
function attemptsOf(tx: Queries, reports: readonly Evidence[]) {
  const works = canonicalJson([
    ...new Set(reports.map(({ workId }) => workId)),
  ]);
  const listed = sql`(SELECT value FROM json_each(${works}))`;
  const records = tx.all<{
    entity: string;
    revision: bigint;
    binding: string;
    body: string;
  }>(
    sql`SELECT entity,revision,binding,body FROM event_record
      WHERE p='work' AND family=${RUN_RECORD} AND entity IN ${listed}`,
  );
  const leases = tx.all<{ work_id: string; attempt_no: bigint; lease: string }>(
    sql`SELECT work_id,attempt_no,lease_id AS lease FROM attempt
      WHERE p='work' AND work_id IN ${listed}`,
  );
  return {
    records: new Map(
      records.map((row) => [
        attemptKey(row.entity, row.revision),
        runRecordIn(row)?.record,
      ]),
    ),
    leases: new Map(
      leases.map((row) => [attemptKey(row.work_id, row.attempt_no), row.lease]),
    ),
  };
}

/** All stored reports of the same run and kind, in the order they came in. */
function allOfRun(tx: Queries, { source, eventId, runId }: Evidence) {
  return tx
    .all<{ rowid: bigint }>(
      sql`SELECT rowid FROM observation WHERE p='work' AND source=${source}
        AND event_id=${eventId} AND run_id IS ${runId} ORDER BY revision`,
    )
    .flatMap(
      ({ rowid }) =>
        readable(() =>
          readEvidence(tx, sql`o.rowid=${rowid}`).map((report) => ({
            report,
            lines: tokenLines(tx, report),
          })),
        ) ?? [],
    );
}

/** Whether a row has all that this report could still tell it. A report without
 * a mark is not compared: the row may have a model as `other` that the Hub knows
 * by name since, and that contradicts nothing. */
function isTold(record: RunRecord | undefined, statement: KeptReport) {
  const known = record?.reports.find((one) => sameRun(one, statement));
  return (
    known?.disputed === "first" ||
    (known !== undefined && !known.disputed && !statement.disputed)
  );
}

/** Take up the stored reports that no row holds: those from before the Hub kept
 * these rows, and those that an older Hub took in. A report that cannot be read
 * is passed over, so it stops no upkeep. True while there are more. */
export function recordStoredRuns(
  tx: Queries,
  partition: string,
  nowMs: number,
) {
  const after = looked.get(tx);
  if (partition !== "work" || after === null) return false;
  const [atMs, source, eventId, revision] = after ?? [0, "", "", 0];
  const places = tx.all<{
    rowid: bigint;
    at: bigint;
    source: string;
    event_id: string;
    revision: bigint;
  }>(
    sql`SELECT o.rowid,${countedSql} AS at,o.source,o.event_id,o.revision FROM observation AS o
      WHERE o.p='work' AND ${countedSql}>=${atMs} AND substr(o.event_id,1,10)='["result",'
      AND (${countedSql},o.source,o.event_id,o.revision)>(${atMs},${source},${eventId},${revision})
      ${countedOrder} LIMIT ${PAGE}`,
  );
  const page = places.flatMap(
    ({ rowid }) =>
      readable(() => readEvidence(tx, sql`o.rowid=${rowid}`)) ?? [],
  );
  const { records, leases } = attemptsOf(tx, page);
  let hasWritten = false;
  for (const report of page) {
    const { workId, attempt } = report;
    if (workId === null || attempt === null) continue;
    const key = attemptKey(workId, attempt);
    const leaseId = leases.get(key);
    // It throws before it writes, if it does.
    const keep = () => {
      if (isTold(records.get(key), statementOf(report, [], leaseId)))
        return false;
      const said = allOfRun(tx, report);
      return keepRunRecord(
        tx,
        { workId, attempt },
        said.map((one) => statementOf(one.report, one.lines, leaseId)),
        said.map((one) => one.report.boundary ?? []),
        nowMs,
      );
    };
    if (readable(keep)) hasWritten = true;
  }
  // The next step reads this page again, since the decision may be undone.
  if (hasWritten) return true;
  const last = places.length === PAGE ? places.at(-1) : undefined;
  looked.set(
    tx,
    last
      ? [Number(last.at), last.source, last.event_id, Number(last.revision)]
      : null,
  );
  return last !== undefined;
}
