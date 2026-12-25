// Scope: the readings that tell when a disk or an account runs out, and the
// warnings drawn from them. Both are observations of the directory partition.
// One decision stores a pass's readings and starts or ends the warnings, so a
// restart neither loses a warning nor gives it twice.
import type { AccountBudget, HostStatusRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  type RunOutForecast,
  type RunOutKind,
  type RunOutOutlook,
  type RunOutReading,
  runOutOutlook,
  warnsOfRunOut,
  windowStart,
} from "../core/run-out.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  storedInteger,
  unchanged,
} from "./connection.ts";
import { readEnrollments } from "./enrollment-records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, hostPartition, parseStoredJson } from "./records.ts";

const PARTITION = "directory";
const READING = "run-out-reading";
const WARNING = "run-out-warning";
const DAY_MS = 86_400_000;
/** Long enough to see a weekly clean-up twice. */
export const READINGS_KEPT_MS = 21 * DAY_MS;
/** An account's pace rests on its last hours. */
const ACCOUNT_READ_MS = DAY_MS;
/** How many old rows one decision removes, so its log entry stays small. */
const BATCH = 500;

export interface RunOutLeads {
  /** How long before the earliest time a warning starts. */
  readonly diskMs: number;
  readonly accountMs: number;
}

export interface DiskSpace {
  readonly freeBytes: number;
  readonly totalBytes: number;
}

/** What runs out. An account that several hosts share has no host. */
export type RunOutSubject =
  | { readonly kind: "disk"; readonly machine: "hub" }
  | {
      readonly kind: "account";
      readonly provider: AccountBudget["provider"];
      readonly name: string;
      readonly hostId: string | null;
      /** Tells accounts of one host apart that have the same name. */
      readonly nth: number;
      readonly window: AccountBudget["windows"][number]["name"];
      readonly group: string | null;
    };

export interface RunOutWarning {
  readonly subject: RunOutSubject;
  readonly state: "open" | "ended";
  readonly atMs: number;
  /** The forecast that started it. The current one is in the outlook. */
  readonly forecast: RunOutForecast;
}

interface StoredWarning extends RunOutWarning {
  readonly revision: number;
  /** Whether the Hub's program said that it told of it. */
  readonly told: boolean;
}

export interface RunOutState {
  readonly subject: RunOutSubject;
  readonly outlook: RunOutOutlook;
  /** When the present warning started. */
  readonly warnedAtMs: number | null;
}

interface NewReading {
  readonly subject: RunOutSubject;
  readonly atMs: number;
  readonly details: StoredReading;
}

/** An account keeps its reserve apart, because its owner can change it. */
type StoredReading =
  | { readonly left: number; readonly full: number }
  | {
      readonly used: number;
      readonly reserve: number;
      readonly resetsAtMs: number | null;
    };

const keyOf = (subject: RunOutSubject) => canonicalJson(subject);
const subjectOf = (key: string) => parseStoredJson(key) as RunOutSubject;

/** The windows of one host's accounts that its agents' work uses. */
function accountReadings(
  accounts: readonly AccountBudget[],
  hostId: string,
  reportedAtMs: number,
): NewReading[] {
  const named = new Map<string, number>();
  return accounts.flatMap(
    ({ provider, name, shared, windows, readAtMs, noReading }) => {
      const same = `${provider} ${name}`;
      const nth = shared ? 0 : (named.get(same) ?? 0);
      if (!shared) named.set(same, nth + 1);
      if (readAtMs === null || noReading) return [];
      return windows.flatMap((window) =>
        window.usedPercent === null || window.applies === false
          ? []
          : [
              {
                subject: {
                  kind: "account" as const,
                  provider,
                  name,
                  hostId: shared ? null : hostId,
                  nth,
                  window: window.name,
                  group: window.group ?? null,
                },
                // The host's clock may be ahead of the Hub's.
                atMs: Math.min(readAtMs, reportedAtMs),
                details: {
                  used: window.usedPercent,
                  reserve: window.reservePercent ?? 0,
                  resetsAtMs: window.resetsAtMs,
                },
              },
            ],
      );
    },
  );
}

/** What each enrolled host's present process last said of its accounts. */
function reportedAccounts(db: Queries, nowMs: number): NewReading[] {
  return readEnrollments(db).flatMap(
    ({ hostId, boot, status, grantExpiresAtMs }) => {
      if (status !== "active" || grantExpiresAtMs <= nowMs) return [];
      const row = first<{ details: string; observed_ms: bigint }>(
        db,
        sql`SELECT details,observed_ms FROM observation
          WHERE p=${hostPartition(hostId)} AND source='host-status' AND event_id=${boot}
          ORDER BY revision DESC LIMIT 1`,
      );
      if (!row) return [];
      const { payload } = parseStoredJson(row.details) as {
        payload: HostStatusRequest["payload"];
      };
      return accountReadings(
        payload.accountBudgets ?? [],
        hostId,
        storedInteger(row.observed_ms, "host report time"),
      );
    },
  );
}

function lastRevision(db: Queries, source: string, key: string): number {
  const row = first<{ last: bigint | null }>(
    db,
    sql`SELECT max(revision) AS last FROM observation
      WHERE p=${PARTITION} AND source=${source} AND event_id=${key}`,
  );
  return storedInteger(row?.last ?? 0n, "last run-out record");
}

function insert(
  db: Queries,
  source: string,
  key: string,
  revision: number,
  atMs: number,
  nowMs: number,
  details: object,
) {
  db.run(sql`INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES (${PARTITION},${source},${key},${revision},${key},${atMs},${nowMs},'complete',
      ${canonicalJson({ ...details, version: 1 })})`);
}

/** Store the readings that are newer than the last ones. A reading's time is
 * its revision, so one that two hosts report counts once. */
function store(db: Queries, readings: readonly NewReading[], nowMs: number) {
  let stored = false;
  // Several hosts may report one shared account, and each reading counts.
  const inOrder = readings.toSorted((one, other) => one.atMs - other.atMs);
  for (const { subject, atMs, details } of inOrder) {
    const key = keyOf(subject);
    // The clock was ahead once. Readings of that time would hide later ones.
    if (lastRevision(db, READING, key) > nowMs)
      db.run(sql`DELETE FROM observation WHERE p=${PARTITION} AND source=${READING}
        AND event_id=${key} AND revision>${nowMs}`);
    if (atMs <= 0 || atMs > nowMs || atMs <= lastRevision(db, READING, key))
      continue;
    insert(db, READING, key, atMs, atMs, nowMs, details);
    stored = true;
  }
  return stored;
}

const keysOf = (db: Queries, source: string) =>
  db
    .all<{ event_id: string }>(
      sql`SELECT DISTINCT event_id FROM observation WHERE p=${PARTITION} AND source=${source}
        ORDER BY event_id`,
    )
    .map(({ event_id }) => event_id);

function trim(db: Queries, key: string, beforeMs: number): boolean {
  const old = db.all<{ revision: bigint }>(
    sql`SELECT revision FROM observation WHERE p=${PARTITION} AND source=${READING}
      AND event_id=${key} AND revision<${beforeMs} ORDER BY revision LIMIT ${BATCH}`,
  );
  const through = old.at(-1)?.revision;
  if (through === undefined) return false;
  db.run(sql`DELETE FROM observation WHERE p=${PARTITION} AND source=${READING}
    AND event_id=${key} AND revision<=${storedInteger(through, "old reading")}`);
  return true;
}

/** The readings that a forecast needs. Those since an open warning show
 * whether the account's window has begun anew. */
function seriesOf(
  db: Queries,
  key: string,
  kind: RunOutKind,
  nowMs: number,
  open?: RunOutWarning,
) {
  const sinceMs =
    kind === "disk"
      ? nowMs - READINGS_KEPT_MS
      : Math.min(
          nowMs - ACCOUNT_READ_MS,
          (open?.atMs ?? nowMs) - ACCOUNT_READ_MS,
        );
  const read = (where: ReturnType<typeof sql>) =>
    db
      .all<{ revision: bigint; details: string }>(
        sql`SELECT revision,details FROM observation WHERE p=${PARTITION}
          AND source=${READING} AND event_id=${key} AND revision<=${nowMs} ${where}`,
      )
      .map(({ revision, details }) => ({
        atMs: storedInteger(revision, "reading time"),
        details: parseStoredJson(details) as StoredReading,
      }));
  const recent = read(sql`AND revision>=${sinceMs} ORDER BY revision`);
  // An old last reading is still shown, as an old one.
  const stored = recent.length
    ? recent
    : read(sql`ORDER BY revision DESC LIMIT 1`);
  const newest = stored.at(-1)?.details;
  if (!newest) return undefined;
  const reserve = "used" in newest ? newest.reserve : 0;
  const readings = stored.map(
    ({ atMs, details }): RunOutReading =>
      "used" in details
        ? {
            atMs,
            left: Math.max(0, 100 - reserve - details.used),
            resetsAtMs: details.resetsAtMs,
          }
        : { atMs, left: details.left },
  );
  return { readings, full: "full" in newest ? newest.full : 100 };
}

/** The subject's warnings, the newest first. They go with its readings, so
 * they stay few. */
function warningsOf(db: Queries, key: string): StoredWarning[] {
  const rows = db.all<{
    revision: bigint;
    occurred_ms: bigint;
    details: string;
  }>(
    sql`SELECT revision,occurred_ms,details FROM observation WHERE p=${PARTITION}
      AND source=${WARNING} AND event_id=${key} ORDER BY revision DESC`,
  );
  return rows.map((row) => {
    const { state, forecast, told } = parseStoredJson(
      row.details,
    ) as StoredWarning;
    return {
      subject: subjectOf(key),
      state,
      atMs: storedInteger(row.occurred_ms, "warning time"),
      forecast,
      revision: storedInteger(row.revision, "warning revision", 1),
      told,
    };
  });
}

const openWarning = (db: Queries, key: string) => {
  const [latest] = warningsOf(db, key);
  return latest?.state === "open" ? latest : undefined;
};

/** Whether the account's window began anew after the warning started. */
function hasReset(
  warning: RunOutWarning,
  readings: readonly RunOutReading[],
  nowMs: number,
): boolean {
  if (warning.subject.kind !== "account") return false;
  const resetsAtMs = readings.at(-1)?.resetsAtMs;
  if (resetsAtMs && resetsAtMs <= nowMs) return true;
  const start = windowStart(readings);
  return start > 0 && (readings[start]?.atMs ?? 0) > warning.atMs;
}

/** What a pass changes in a subject's warning, if anything. A missing or old
 * reading and too few of them never end one: they do not say that there is
 * room. */
function decide(
  subject: RunOutSubject,
  series: ReturnType<typeof seriesOf>,
  open: RunOutWarning | undefined,
  leads: RunOutLeads,
  nowMs: number,
): RunOutWarning | undefined {
  const ended = open && { ...open, state: "ended" as const, atMs: nowMs };
  // Its last reading was removed: nobody reports this subject any more.
  if (!series) return ended;
  const { readings, full } = series;
  const isOver = open && hasReset(open, readings, nowMs);
  const outlook = runOutOutlook(subject.kind, readings, full, nowMs);
  if (outlook?.state !== "forecast") return isOver ? ended : undefined;
  const leadMs = subject.kind === "disk" ? leads.diskMs : leads.accountMs;
  const warns = warnsOfRunOut(outlook, leadMs, nowMs, !!open && !isOver);
  if (open) return isOver || !warns ? ended : undefined;
  return warns
    ? {
        subject,
        state: "open",
        atMs: nowMs,
        forecast: outlook.forecast,
      }
    : undefined;
}

function keepWarning(
  db: Queries,
  key: string,
  { state, atMs, forecast }: RunOutWarning,
) {
  const revision = lastRevision(db, WARNING, key) + 1;
  const details = { state, forecast, told: false };
  insert(db, WARNING, key, revision, atMs, atMs, details);
}

/** Warnings go as readings do, so a subject that is gone leaves nothing. An
 * open one stays as long as it stands. */
function trimWarnings(db: Queries, key: string, beforeMs: number): boolean {
  const open = openWarning(db, key)?.revision ?? Number.MAX_SAFE_INTEGER;
  const old = sql`p=${PARTITION} AND source=${WARNING} AND event_id=${key}
    AND revision<${open} AND occurred_ms<${beforeMs}`;
  if (!first(db, sql`SELECT 1 FROM observation WHERE ${old} LIMIT 1`))
    return false;
  db.run(sql`DELETE FROM observation WHERE ${old}`);
  return true;
}

export function runOutOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  return {
    /** Store what the Hub's disk and the hosts' accounts have left now, and
     * start or end the warnings. Returns those nobody was told of yet, also
     * from a pass whose Hub stopped before it told of them. */
    recordRunOut(disk: DiskSpace | undefined, leads: RunOutLeads) {
      return mutate(PARTITION, [], (tx) => {
        const nowMs = now();
        const readings = reportedAccounts(tx, nowMs);
        if (disk)
          readings.push({
            subject: { kind: "disk", machine: "hub" },
            atMs: nowMs,
            details: { left: disk.freeBytes, full: disk.totalBytes },
          });
        const beforeMs = nowMs - READINGS_KEPT_MS;
        let wrote = store(tx, readings, nowMs);
        const untold: StoredWarning[] = [];
        const keys = new Set([...keysOf(tx, READING), ...keysOf(tx, WARNING)]);
        for (const key of keys) {
          if (trim(tx, key, beforeMs)) wrote = true;
          if (trimWarnings(tx, key, beforeMs)) wrote = true;
          const subject = subjectOf(key);
          const open = openWarning(tx, key);
          const series = seriesOf(tx, key, subject.kind, nowMs, open);
          const warning = decide(subject, series, open, leads, nowMs);
          if (warning) {
            keepWarning(tx, key, warning);
            wrote = true;
          }
          untold.push(
            ...warningsOf(tx, key)
              .filter(({ told }) => !told)
              .toReversed(),
          );
        }
        return { ...(wrote ? changed : unchanged), untold };
      });
    },

    /** Keep that somebody was told of these warnings. */
    toldOfRunOut(warnings: readonly StoredWarning[]) {
      return mutate(PARTITION, [], (tx) => {
        for (const { subject, revision, state, forecast } of warnings)
          tx.run(sql`UPDATE observation
            SET details=${canonicalJson({ state, forecast, told: true, version: 1 })}
            WHERE p=${PARTITION} AND source=${WARNING}
              AND event_id=${keyOf(subject)} AND revision=${revision}`);
        return warnings.length ? changed : unchanged;
      });
    },

    /** The last reading of each subject, its forecast if there is one, and
     * since when its warning stands. */
    runOutStates(nowMs: number): RunOutState[] {
      return readQuery(() =>
        keysOf(read, READING).flatMap((key) => {
          const subject = subjectOf(key);
          const series = seriesOf(read, key, subject.kind, nowMs);
          const outlook =
            series &&
            runOutOutlook(subject.kind, series.readings, series.full, nowMs);
          return outlook
            ? [
                {
                  subject,
                  outlook,
                  warnedAtMs: openWarning(read, key)?.atMs ?? null,
                },
              ]
            : [];
        }),
      );
    },
  };
}
