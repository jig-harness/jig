/**
 * A provider account's budget record: each launch on the account, what it
 * reserved against the day's cap and what it cost, in the machine's budget
 * database (table `provider_pass`, beside the tracker budget and the cost
 * ledger; design/provider-accounts.md § The spend cap).
 *
 * Jig does not send a provider's model requests: a harness does, from inside
 * a pass Jig started. So the budget is kept per launch, not per request:
 *
 * - **A reservation** is written when the launch is admitted: the account's
 *   per-run ceiling, else the mean cost of its last 20 passes with a known
 *   cost, else one tenth of the daily cap. It counts on the day it was taken
 *   until the pass ends. A launch that never started gives it back.
 * - **The end** replaces the reservation with the cost the harness reported,
 *   or the cost the configured price gives its tokens, on the day the pass
 *   ended. A pass whose cost is unknown keeps its whole reservation for that
 *   day, beside whatever cost some of its requests reported, as does one whose
 *   end was never recorded: neither is counted as free.
 * - **The day's spend** is everything the account's rows count on its date in
 *   the cap's time zone, and every reservation still running, whichever day
 *   it was taken on. A reservation from the retired local dispatcher ages
 *   out with settled rows after the retention window.
 *
 * Each pass's own row carries its stage, item, repository, model and tokens:
 * the hourly cost ledger (`ledger.ts`) sums passes by account and stage, and
 * the row here is where one pass's cost is read. A store that does not exist
 * yet reads as no spending; one that exists and cannot be read reads as
 * unavailable, which the cap refuses on.
 */
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { errnoCode, swallow } from "../../../../../plugin/shared/errors.ts";
import {
  inTransaction,
  openDatabase,
  openReadOnly,
} from "../../../../../plugin/shared/records/db.ts";
import { currentLedgerPath } from "../../../../../plugin/shared/outbound/ledger.ts";
import { capDay } from "./provider-money.ts";
import { BUDGET_MIGRATIONS } from "../../../../../plugin/shared/outbound/schema.ts";

/** How long settled passes and reservations from the retired dispatcher are kept. */
const RETENTION_MS = 8 * 24 * 3_600_000;

/**
 * The rows of account `?1` that the report and admission count on cap day
 * `?2`: that day's rows, and its reservations still open from other days. Two
 * queries rather than one `OR`, for which SQLite reads all the account's rows.
 */
export const ACCOUNT_DAY_ROWS = `(
  SELECT stage, source, reserved, cost FROM provider_pass
  WHERE account = ?1 AND day = ?2
  UNION ALL
  SELECT stage, source, reserved, cost FROM provider_pass
  WHERE account = ?1 AND source = 'reserved' AND day <> ?2)`;

/** How many of an account's latest passes with a known cost its reservation is the mean of. */
const MEAN_OF_PASSES = 20;

/**
 * Where a pass's cost came from: `reserved` while it runs; `reported` by the
 * harness or the provider; `priced` from the configured price (an estimate);
 * `flat` for a flat-rate plan, whose passes are not priced per token;
 * `unknown` when neither reported nor priced, counted at its reservation.
 */
export type CostSource =
  | "reserved"
  | "reported"
  | "priced"
  | "flat"
  | "unknown";

/** One launch on a provider account, as its row keeps it. */
export interface ProviderPass {
  launch: string;
  /** The account's identity (`provider:<provider>:<fingerprint>`), which a rename of the account keeps. */
  account: string;
  provider: string;
  /** The stage that ran: `Pickup`, `Rearm`, `Followup` or `Steward`. */
  stage: string;
  /** The item or pull request the pass worked on, where it named one. */
  item: string | null;
  repository: string | null;
  model: string | null;
  /** The account's date the row counts on, in its cap's time zone. */
  day: string;
  reservedMicros: number;
  /** The pass's cost; `null` while it runs. Of an unknown cost, the part some requests reported, else `null`. */
  costMicros: number | null;
  source: CostSource;
  inputTokens: number | null;
  outputTokens: number | null;
  startedAt: number;
  endedAt: number | null;
}

/** What one day's rows of an account count. */
export interface DaySpend {
  day: string;
  /** The known costs of the passes that ended that day, the reported parts of unknown ones included. */
  spentMicros: number;
  /** The reservations of the passes still running. */
  runningMicros: number;
  /** The reservations kept for passes whose cost is unknown. */
  retainedMicros: number;
  /** Passes that ended that day. */
  passes: number;
  /** Of those, the ones whose cost is unknown. */
  unknown: number;
  /** The record could not be read; the other fields then say nothing of the day. */
  unavailable: boolean;
}

/** Everything a day counts against the cap. */
export function usedMicros(spend: DaySpend): number {
  return spend.spentMicros + spend.runningMicros + spend.retainedMicros;
}

interface RawPass {
  launch: string;
  account: string;
  provider: string;
  stage: string;
  item: string | null;
  repository: string | null;
  model: string | null;
  day: string;
  reserved: number;
  cost: number | null;
  source: CostSource;
  input_tokens: number | null;
  output_tokens: number | null;
  started_at: number;
  ended_at: number | null;
}

function passOf(row: RawPass): ProviderPass {
  return {
    launch: row.launch,
    account: row.account,
    provider: row.provider,
    stage: row.stage,
    item: row.item,
    repository: row.repository,
    model: row.model,
    day: row.day,
    reservedMicros: row.reserved,
    costMicros: row.cost,
    source: row.source,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/** Run `write` on the budget database at `path`; nothing when it cannot be opened. */
function writing(
  path: string,
  what: string,
  write: (db: Database) => void,
): boolean {
  try {
    const opened = openDatabase({ path, migrations: BUDGET_MIGRATIONS });
    if (!opened.ok) {
      swallow(opened.failure, `the provider budget record: ${what}`);
      return false;
    }
    const db = opened.value;
    inTransaction(db, () => write(db));
    return true;
  } catch (error) {
    swallow(error, `the provider budget record: ${what}`);
    return false;
  }
}

/**
 * Run `read` on the budget database at `path` without creating or migrating
 * it; `fallback` when there is none or it has no pass table, and `failed`
 * (else `fallback`) when it exists but cannot be read.
 */
function reading<T>(
  path: string,
  fallback: T,
  read: (db: Database) => T,
  failed: T = fallback,
): T {
  const opened = openReadOnly({ path, migrations: BUDGET_MIGRATIONS });
  if (!opened.ok) {
    swallow(opened.failure, "read the provider budget record");
    return failed;
  }
  if (opened.value === null) return fallback;
  const db = opened.value.db;
  try {
    const kept = db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_pass'",
      )
      .get();
    return kept === null ? fallback : read(db);
  } catch (error) {
    swallow(error, "read the provider budget record");
    return failed;
  } finally {
    db.close();
  }
}

/** What a launch's reservation is written with. */
export interface Reservation {
  launch: string;
  account: string;
  provider: string;
  stage: string;
  item: string | null;
  repository: string | null;
  reservedMicros: number;
  zone: string;
  at: number;
  /** The day's cap: the reservation is written only while the day's remaining room, read in the same transaction, covers it. */
  capMicros?: number;
}

/** Hold `reservedMicros` of the account's day for the launch, until its end replaces it; whether the reservation was written. */
export function reservePass(
  input: Reservation,
  path = currentLedgerPath(),
): boolean {
  let refused = false;
  const written = writing(path, "reserve a launch", (db) => {
    // Current procedure attempts have their own recovery record. Only open
    // rows from the retired dispatcher age out without that kind of recovery.
    db.query(
      `DELETE FROM provider_pass
       WHERE COALESCE(ended_at, started_at) < ?
         AND (source <> 'reserved' OR stage IN ('Pickup', 'Rearm', 'Followup', 'Steward'))`,
    ).run(input.at - RETENTION_MS);
    if (input.capMicros !== undefined) {
      const day = capDay(input.at, input.zone);
      const used = usedMicros(daySpendOf(db, input.account, day));
      const own = db
        .query(
          "SELECT reserved FROM provider_pass WHERE launch = ? AND source = 'reserved'",
        )
        .get(input.launch) as { reserved: number } | null;
      const remaining = input.capMicros - (used - (own?.reserved ?? 0));
      if (remaining <= 0 || remaining < input.reservedMicros) {
        refused = true;
        return;
      }
    }
    db.query(
      `INSERT OR REPLACE INTO provider_pass
       (launch, account, provider, stage, item, repository, model, day, reserved, cost, source, input_tokens, output_tokens, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 'reserved', NULL, NULL, ?, NULL)`,
    ).run(
      input.launch,
      input.account,
      input.provider,
      input.stage,
      input.item,
      input.repository,
      capDay(input.at, input.zone),
      Math.max(0, Math.round(input.reservedMicros)),
      input.at,
    );
  });
  return written && !refused;
}

/** Give back the reservation of a launch that never started; an ended pass's row stays. */
export function givePassBack(launch: string, path = currentLedgerPath()): void {
  writing(path, "give a reservation back", (db) => {
    db.query(
      "DELETE FROM provider_pass WHERE launch = ? AND source = 'reserved'",
    ).run(launch);
  });
}

/** Settle an open reservation whose process died before settling, keeping its reserved amount on that day only. */
export function settleOpenReservation(
  launch: string,
  at: number,
  path = currentLedgerPath(),
): boolean {
  try {
    statSync(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return true;
    swallow(
      error,
      "provider budget ledger could not be inspected before settling",
    );
    return false;
  }
  return writing(path, "settle an abandoned reservation", (db) => {
    db.query(
      `UPDATE provider_pass SET source = 'unknown', ended_at = ?
       WHERE launch = ? AND source = 'reserved'`,
    ).run(at, launch);
  });
}

/** What a pass's end replaces its reservation with. */
export interface PassEnd {
  launch: string;
  /** The known cost; an `unknown` source keeps the reservation, and this is the reported part, else `null`. */
  costMicros: number | null;
  source: Exclude<CostSource, "reserved">;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  zone: string;
  at: number;
}

/** Record a pass's end on the day it ended; a launch with no reservation (reserved by an earlier release, or never) gets a row of its own from `fallback`. */
export function settlePass(
  end: PassEnd,
  fallback: Omit<Reservation, "at" | "zone">,
  path = currentLedgerPath(),
): boolean {
  return writing(path, "record a pass's cost", (db) => {
    const day = capDay(end.at, end.zone);
    const known = db
      .query("SELECT started_at, ended_at FROM provider_pass WHERE launch = ?")
      .get(end.launch) as {
      started_at: number;
      ended_at: number | null;
    } | null;
    if (known === null)
      db.query(
        `INSERT INTO provider_pass
         (launch, account, provider, stage, item, repository, model, day, reserved, cost, source, input_tokens, output_tokens, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, 'reserved', NULL, NULL, ?, NULL)`,
      ).run(
        end.launch,
        fallback.account,
        fallback.provider,
        fallback.stage,
        fallback.item,
        fallback.repository,
        day,
        Math.max(0, Math.round(fallback.reservedMicros)),
        end.at,
      );
    // Settlement is retried after a wrapper crash. Preserve the first
    // authoritative result rather than replacing it with a later, less
    // complete transcript read (or moving its spend to another day).
    else if (known.ended_at !== null) return;
    db.query(
      `UPDATE provider_pass SET day = ?, cost = ?, source = ?, model = ?,
         input_tokens = ?, output_tokens = ?, ended_at = ?
       WHERE launch = ?`,
    ).run(
      day,
      end.costMicros === null ? null : Math.max(0, Math.round(end.costMicros)),
      end.source,
      end.model,
      end.inputTokens,
      end.outputTokens,
      end.at,
      end.launch,
    );
  });
}

/** A verified cost that replaces a launch's open reservation or unknown settlement. */
export interface PassCorrection {
  launch: string;
  costMicros: number;
  source: "reported" | "priced";
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  zone: string;
  at: number;
  /** Keep the row's reservation day when settling an interrupted launch from `reserved`. */
  keepDay?: boolean;
}

/**
 * Replace an open reservation or unknown settlement with a verified cost.
 * Idempotent: a launch already settled with a known cost stays untouched.
 * Preserves an already-ended unknown pass's cap day and end time so the
 * correction adjusts that day instead of moving spend to another day.
 */
export function reconcilePass(
  correction: PassCorrection,
  fallback: Omit<Reservation, "at" | "zone">,
  path = currentLedgerPath(),
): boolean {
  return writing(path, "reconcile a pass's cost", (db) => {
    const day = capDay(correction.at, correction.zone);
    const cost = Math.max(0, Math.round(correction.costMicros));
    const known = db
      .query("SELECT source, day, ended_at FROM provider_pass WHERE launch = ?")
      .get(correction.launch) as {
      source: CostSource;
      day: string;
      ended_at: number | null;
    } | null;
    if (known === null) {
      db.query(
        `INSERT INTO provider_pass
         (launch, account, provider, stage, item, repository, model, day, reserved, cost, source, input_tokens, output_tokens, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        correction.launch,
        fallback.account,
        fallback.provider,
        fallback.stage,
        fallback.item,
        fallback.repository,
        correction.model,
        day,
        Math.max(0, Math.round(fallback.reservedMicros)),
        cost,
        correction.source,
        correction.inputTokens,
        correction.outputTokens,
        correction.at,
        correction.at,
      );
      return;
    }
    if (known.source !== "reserved" && known.source !== "unknown") return;
    const nextDay =
      known.source === "unknown" || correction.keepDay === true
        ? known.day
        : day;
    const endedAt =
      known.source === "unknown" && known.ended_at !== null
        ? known.ended_at
        : correction.at;
    db.query(
      `UPDATE provider_pass SET day = ?, cost = ?, source = ?, model = ?,
         input_tokens = ?, output_tokens = ?, ended_at = ?
       WHERE launch = ?`,
    ).run(
      nextDay,
      cost,
      correction.source,
      correction.model,
      correction.inputTokens,
      correction.outputTokens,
      endedAt,
      correction.launch,
    );
  });
}

/** What the account's rows count on `day`. */
export function daySpend(
  account: string,
  day: string,
  path = currentLedgerPath(),
): DaySpend {
  const none: DaySpend = {
    day,
    spentMicros: 0,
    runningMicros: 0,
    retainedMicros: 0,
    passes: 0,
    unknown: 0,
    unavailable: false,
  };
  return reading(
    path,
    none,
    (db) => {
      return daySpendOf(db, account, day);
    },
    { ...none, unavailable: true },
  );
}

/** One account's day, read on an open database. */
function daySpendOf(db: Database, account: string, day: string): DaySpend {
  const row = db
    .query(
      `SELECT
       COALESCE(SUM(CASE WHEN source <> 'reserved' THEN cost END), 0) AS spent,
       COALESCE(SUM(CASE WHEN source = 'reserved' THEN reserved END), 0) AS running,
       COALESCE(SUM(CASE WHEN source = 'unknown' THEN reserved END), 0) AS retained,
       COUNT(CASE WHEN source <> 'reserved' THEN 1 END) AS passes,
       COUNT(CASE WHEN source = 'unknown' THEN 1 END) AS unknown
     FROM ${ACCOUNT_DAY_ROWS}`,
    )
    .get(account, day) as {
    spent: number;
    running: number;
    retained: number;
    passes: number;
    unknown: number;
  };
  return {
    day,
    spentMicros: row.spent,
    runningMicros: row.running,
    retainedMicros: row.retained,
    passes: row.passes,
    unknown: row.unknown,
    unavailable: false,
  };
}

/** The mean known cost of the account's latest passes (`MEAN_OF_PASSES`); `null` when none ended with one. */
export function meanPassCost(
  account: string,
  path = currentLedgerPath(),
): number | null {
  return reading(path, null, (db) => {
    const costs = db
      .query(
        `SELECT cost FROM provider_pass
         WHERE account = ? AND cost IS NOT NULL AND source IN ('reported', 'priced')
         ORDER BY ended_at DESC LIMIT ?`,
      )
      .all(account, MEAN_OF_PASSES) as { cost: number }[];
    if (costs.length === 0) return null;
    const sum = costs.reduce((total, row) => total + row.cost, 0);
    return Math.round(sum / costs.length);
  });
}

/** What one stage's rows of one cost source count on a day. */
export interface StageDay {
  stage: string;
  source: CostSource;
  passes: number;
  /** What the rows count against the cap: a known cost, else the reservation; an unknown cost counts both its reservation and its reported part. */
  usedMicros: number;
  /** The rows' known costs, the reported parts of unknown ones included. */
  costMicros: number;
  /** Rows whose known cost passed the ceiling. */
  overCeiling: number;
}

/** The account's rows that count on `day`, summed by stage and cost source; `ceilingMicros` is the per-run ceiling, `null` for none. */
export function dayStages(
  account: string,
  day: string,
  ceilingMicros: number | null,
  path = currentLedgerPath(),
): StageDay[] {
  return reading(
    path,
    [] as StageDay[],
    (db) =>
      db
        .query(
          `SELECT stage, source, COUNT(*) AS passes,
             SUM(CASE WHEN source = 'unknown' THEN reserved + COALESCE(cost, 0)
                      WHEN source = 'reserved' THEN reserved
                      ELSE COALESCE(cost, reserved) END) AS usedMicros,
             COALESCE(SUM(cost), 0) AS costMicros,
             COUNT(CASE WHEN cost > ?3 THEN 1 END) AS overCeiling
           FROM ${ACCOUNT_DAY_ROWS} GROUP BY stage, source`,
        )
        .all(account, day, ceilingMicros) as StageDay[],
  );
}

/** The row of one launch; `null` when it has none. */
export function launchPass(
  launch: string,
  path = currentLedgerPath(),
): ProviderPass | null {
  return reading(path, null, (db) => {
    const row = db
      .query("SELECT * FROM provider_pass WHERE launch = ?")
      .get(launch) as RawPass | null;
    return row === null ? null : passOf(row);
  });
}
