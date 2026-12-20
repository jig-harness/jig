/**
 * The capacity report's reads of the dispatcher's own records: its launch
 * records and account startup rows (the state database, opened read-only)
 * and its tick receipts' account weights. A record that does not read
 * whole is left out and reported with its cause (`capacity-unread.ts`),
 * never counted as part of what it says: a launch whose exit or sessions
 * column is torn or holds a time or session that does not read, a startup row whose history does not read, a receipt
 * without a readable start time or whose account weights are not a list of
 * weights with a name and a reason.
 */
import type { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import { modelLabel } from "../../shared/agent-harness/token-anatomy.ts";
import {
  type AccountTelemetry,
  DISPATCH_STAGES,
} from "../../shared/capacity/snapshot.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { attempt, failed, ok } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { receiptOrWhy, receiptPathsSince } from "../receipts.ts";
import {
  type CapacityWindow,
  inWindow,
  type LaunchFacts,
  type TickWeights,
} from "./capacity-core.ts";
import type { UnreadLog } from "./capacity-unread.ts";
import type { MachineAccount } from "./machine-config.ts";
import { failureDiagnostic } from "./runtime/process-diagnostic.ts";
import { readOnlyStateDb, statePath } from "./state.ts";

const DAY_MS = 86_400_000;
/** How far before the window a launch with no recorded end may have started and still count as running into it. */
const LOOKBACK_MS = 2 * DAY_MS;

const ACTIONS = new Set<string>(
  DISPATCH_STAGES.filter((stage) => stage !== "interactive"),
);

/** Recorded prices for dispatch launches that started within the report window. */
export interface DispatchCost {
  costMicros: number | null;
  pricedRuns: number;
}

function storedMs(value: unknown): number | null {
  const ms = typeof value === "string" ? parseMs(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

/** A column's JSON: `null` for an empty column, `undefined` for one that does not read. */
function column(text: string | null): unknown {
  if (text === null) return null;
  const parsed = attempt("unreadable", "not JSON", () => JSON.parse(text));
  return parsed.ok ? parsed.value : undefined;
}

interface LaunchRow {
  id: string;
  record: string;
  exit: string | null;
  result_at: string | null;
  sessions: string | null;
  pass_stage?: unknown;
  billing?: unknown;
  cost_micros?: unknown;
  model?: unknown;
  usage?: unknown;
  input_tokens?: unknown;
  cache_write_tokens?: unknown;
  cache_read_tokens?: unknown;
  output_tokens?: unknown;
}

/** A sessions column's ids, lower case; `null` when the column is not a list of entries that each name a session. */
function roundSessions(value: unknown): string[] | null {
  if (value === null) return [];
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const r of value) {
    if (!isMapping(r) || typeof r.session !== "string") return null;
    ids.push(r.session.toLowerCase());
  }
  return ids;
}

/** Whether a field that is present does not hold a time; absent is no fault. */
function badTime(value: unknown): boolean {
  return value !== undefined && value !== null && storedMs(value) === null;
}

function badSession(value: unknown): boolean {
  return value !== undefined && value !== null && typeof value !== "string";
}

/** The launch's end and sessions from its record, exit and sessions columns, or why they do not read. */
function endAndSessions(
  row: LaunchRow,
  record: Record<string, unknown>,
): Pick<LaunchFacts, "endedMs" | "sessions"> | string {
  const exit = column(row.exit);
  if (exit !== null && !isMapping(exit)) return "its exit does not read";
  if (exit !== null && storedMs(exit.at) === null)
    return "its exit has no time that reads";
  if (badTime(record.endedAt) || badTime(row.result_at))
    return "its end time does not read";
  const rounds = roundSessions(column(row.sessions));
  if (rounds === null) return "its round sessions do not read";
  const sessions = new Set(rounds);
  for (const id of [record.sessionId, exit?.session]) {
    if (badSession(id)) return "its session id does not read";
    if (typeof id === "string") sessions.add(id.toLowerCase());
  }
  return {
    endedMs:
      storedMs(record.endedAt) ?? storedMs(exit?.at) ?? storedMs(row.result_at),
    sessions: [...sessions],
  };
}

/** A stored launch under its account's report name, or why it does not read. */
function launchOf(
  row: LaunchRow,
  names: ReadonlyMap<string, string>,
): LaunchFacts | string {
  const record = column(row.record);
  if (!isMapping(record)) return "its record does not read";
  const createdMs = storedMs(record.createdAt);
  const { action, account } = record;
  if (createdMs === null || typeof action !== "string" || !ACTIONS.has(action))
    return "its record has no start time or stage";
  if (typeof account !== "string") return "its record names no account";
  const rest = endAndSessions(row, record);
  if (typeof rest === "string") return rest;
  return {
    action: action as LaunchFacts["action"],
    account: names.get(account) ?? account,
    createdMs,
    ...rest,
  };
}

/**
 * The launches that may overlap the window: those started in it or shortly
 * before, and any earlier one with an end recorded in it. A column that is
 * not JSON gives no time, never a failed query.
 */
const LAUNCH_WINDOW = `WHERE launches.created_at < ?2 AND (
    launches.created_at >= ?1 OR launches.result_at >= ?3
    OR CASE WHEN json_valid(launches.record) THEN json_extract(launches.record, '$.endedAt') END >= ?3
    OR CASE WHEN json_valid(launches.exit) THEN json_extract(launches.exit, '$.at') END >= ?3
  )`;
const LAUNCH_FIELDS =
  "launches.id, launches.record, launches.exit, launches.result_at, launches.sessions";
const LAUNCHES = `SELECT ${LAUNCH_FIELDS} FROM launches ${LAUNCH_WINDOW}`;
/**
 * Whether a launch created before the read's look-back is left out of it: one
 * that records no end the window's read would have found may have been
 * running into the window, and the look-back deliberately counts none of it.
 */
const OPEN_BEFORE_LOOKBACK = `SELECT 1 FROM launches WHERE launches.created_at < ?2 AND NOT (
    launches.created_at >= ?1 OR launches.result_at >= ?3
    OR CASE WHEN json_valid(launches.record) THEN json_extract(launches.record, '$.endedAt') END >= ?3
    OR CASE WHEN json_valid(launches.exit) THEN json_extract(launches.exit, '$.at') END >= ?3
  ) LIMIT 1`;
const LAUNCHES_WITH_USAGE = `SELECT ${LAUNCH_FIELDS}, pass_usage.stage AS pass_stage,
    pass_usage.billing, pass_usage.cost_micros, pass_usage.model, pass_usage.usage,
    pass_usage.input_tokens, pass_usage.cache_write_tokens, pass_usage.cache_read_tokens, pass_usage.output_tokens
  FROM launches LEFT JOIN pass_usage ON pass_usage.launch = launches.id
  ${LAUNCH_WINDOW}`;

/** Pass usage shares the dispatch launch query and its read-only connection. */
function readLaunchRows(
  db: Database,
  window: CapacityWindow,
  path: string,
  unread: UnreadLog,
  includePassUsage: boolean,
): { rows: LaunchRow[]; dispatchCost?: DispatchCost } {
  // Times are stored in one ISO form, so a text comparison selects by time.
  const bounds = [
    isoFromMs(window.sinceMs - LOOKBACK_MS),
    isoFromMs(window.untilMs),
    isoFromMs(window.sinceMs),
  ] as const;
  if (includePassUsage) {
    const usage = attempt("unreadable", "the pass usage did not read", () => {
      const table = db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("pass_usage");
      return table === null
        ? null
        : db
            .query<LaunchRow, [string, string, string]>(LAUNCHES_WITH_USAGE)
            .all(...bounds);
    });
    if (!usage.ok)
      unread.add("dispatchCost", path, failureDiagnostic(usage.failure));
    else if (usage.value !== null)
      return {
        rows: usage.value,
        dispatchCost: { costMicros: null, pricedRuns: 0 },
      };
  }
  return {
    rows: db
      .query<LaunchRow, [string, string, string]>(LAUNCHES)
      .all(...bounds),
  };
}

function storedTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** A pass's observed total. The writer can hold combined input or output when it lacks a breakdown. */
function recordedUsage(
  row: LaunchRow,
  action: LaunchFacts["action"],
): LaunchFacts["passUsage"] {
  if (
    row.pass_stage !== action ||
    (row.usage !== "complete" && row.usage !== "partial")
  )
    return undefined;
  const counts = [
    row.input_tokens,
    row.cache_write_tokens,
    row.cache_read_tokens,
    row.output_tokens,
  ].map(storedTokenCount);
  if (counts.every((count) => count === undefined)) return undefined;
  const [uncached = 0, cacheWrite = 0, cacheRead = 0, output = 0] = counts;
  return {
    model: modelLabel(row.model),
    tokens: { uncached, cacheWrite, cacheRead, output, reasoning: 0 },
    complete:
      row.usage === "complete" && counts.every((count) => count !== undefined),
  };
}

/** Count a recorded price even when its token breakdown is partial. */
function addDispatchPrice(
  sum: DispatchCost,
  row: LaunchRow,
  action: LaunchFacts["action"],
  path: string,
  unread: UnreadLog,
): void {
  const price = row.cost_micros;
  if (row.pass_stage !== action || price == null) return;
  if (
    typeof price !== "number" ||
    !Number.isSafeInteger(price) ||
    price < 0 ||
    (row.billing !== "pay-per-token" && row.billing !== "flat-rate")
  ) {
    unread.add(
      "dispatchCost",
      path,
      `launch ${row.id}: its pass cost did not read`,
    );
    return;
  }
  const total = (sum.costMicros ?? 0) + price;
  if (!Number.isSafeInteger(total)) {
    unread.add(
      "dispatchCost",
      path,
      `launch ${row.id}: its pass cost exceeds the report's numeric range`,
    );
    return;
  }
  sum.costMicros = total;
  sum.pricedRuns++;
}

interface StartupRow {
  problem: string | null;
  since: string | null;
  working_at: string | null;
  death_history: string;
}

/** An account's startup state; `null` when its death history does not read. */
function startupOf(row: StartupRow): AccountTelemetry["startup"] | null {
  const history = column(row.death_history);
  if (!Array.isArray(history)) return null;
  const since = storedMs(row.since);
  return {
    problem:
      row.problem === "sign-in" || row.problem === "breaker"
        ? row.problem
        : null,
    since: since === null ? null : isoFromMs(since),
    quickDeaths: history.filter(
      (d) =>
        isMapping(d) &&
        typeof d.at === "string" &&
        (row.working_at === null || d.at > row.working_at),
    ).length,
  };
}

/** Whether the database needs its active WAL or can be read in place with no sidecars. */
function stateFiles(path: string) {
  return attempt("unreadable", "the state files did not read", () => {
    const main = statSync(path, { throwIfNoEntry: false, bigint: true });
    if (main === undefined) return { mode: "immutable", stamp: null } as const;
    const actual = realpathSync(path);
    const wal = statSync(`${actual}-wal`, { throwIfNoEntry: false });
    if (wal !== undefined && wal.size > 0) {
      const shm = statSync(`${actual}-shm`, { throwIfNoEntry: false });
      return { mode: shm === undefined ? "incomplete" : "live" } as const;
    }
    if (statSync(`${actual}-journal`, { throwIfNoEntry: false }) !== undefined)
      return { mode: "incomplete" } as const;
    return {
      mode: "immutable",
      stamp: `${main.dev}:${main.ino}:${main.size}:${main.mtimeNs}:${main.ctimeNs}`,
    } as const;
  });
}

/** The launches and startup rows the state database holds; none when there is no database yet. */
export function readState(
  root: string,
  window: CapacityWindow,
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
  unread: UnreadLog,
  consumptionOnly = false,
) {
  const where = statePath(root);
  const before = consumptionOnly
    ? stateFiles(where)
    : ok({ mode: "live" } as const);
  if (!before.ok) return before;
  if (before.value.mode === "incomplete")
    return failed(
      "unreadable",
      "the state database's journal is still being recovered",
    );
  const result = readStateRows(
    root,
    window,
    accounts,
    names,
    unread,
    before.value.mode,
    consumptionOnly,
  );
  if (!result.ok || before.value.mode === "live") return result;

  // An immutable reader ignores WAL. Refuse a read that raced a new writer
  // or a checkpoint instead of returning contents that may be stale or torn.
  const after = stateFiles(where);
  if (!after.ok) return after;
  if (
    after.value.mode !== "immutable" ||
    after.value.stamp !== before.value.stamp
  )
    return failed("unreadable", "the state database changed during the read");
  return result;
}

function readStateRows(
  root: string,
  window: CapacityWindow,
  accounts: readonly MachineAccount[],
  names: ReadonlyMap<string, string>,
  unread: UnreadLog,
  mode: "live" | "immutable",
  includePassUsage: boolean,
) {
  const opened = readOnlyStateDb(root, mode);
  if (!opened.ok) return opened;
  const startup = new Map<string, AccountTelemetry["startup"]>();
  if (opened.value === null)
    return ok({
      launches: [] as LaunchFacts[],
      startup,
      dispatchCost: undefined,
      openBeforeLookback: false,
    });
  const { db } = opened.value;
  const where = statePath(root);
  try {
    return attempt("unreadable", "the state database did not read", () => {
      const { rows, dispatchCost } = readLaunchRows(
        db,
        window,
        where,
        unread,
        includePassUsage,
      );
      const launches: LaunchFacts[] = [];
      for (const row of rows) {
        const launch = launchOf(row, names);
        if (typeof launch === "string") {
          unread.add("launchRecords", where, `launch ${row.id}: ${launch}`);
          continue;
        }
        launches.push(launch);
        if (dispatchCost !== undefined && inWindow(launch.createdMs, window)) {
          addDispatchPrice(dispatchCost, row, launch.action, where, unread);
          const passUsage = recordedUsage(row, launch.action);
          if (passUsage !== undefined) launch.passUsage = passUsage;
        }
      }
      const read = db.query(
        "SELECT problem, since, working_at, death_history FROM account_startup WHERE vendor = ? AND config_dir = ?",
      );
      for (const account of accounts) {
        const row = read.get(
          account.vendor,
          account.configDir,
        ) as StartupRow | null;
        if (row === null) continue;
        const state = startupOf(row);
        const name = names.get(account.name) as string;
        if (state === null)
          unread.add(
            "startupRows",
            where,
            `account ${name}: its startup history does not read`,
          );
        else startup.set(name, state);
      }
      const omitted = db
        .query(OPEN_BEFORE_LOOKBACK)
        .get(
          isoFromMs(window.sinceMs - LOOKBACK_MS),
          isoFromMs(window.untilMs),
          isoFromMs(window.sinceMs),
        );
      return {
        launches,
        startup,
        dispatchCost,
        openBeforeLookback: omitted !== null,
      };
    });
  } finally {
    db.close();
  }
}

/** A receipt's account weights, or why they do not read. */
function weightsOf(
  value: unknown,
  names: ReadonlyMap<string, string>,
): TickWeights["weights"] | string {
  if (!Array.isArray(value)) return "its account weights are not a list";
  const weights: TickWeights["weights"] = [];
  for (const w of value) {
    if (
      !isMapping(w) ||
      typeof w.account !== "string" ||
      typeof w.reason !== "string"
    )
      return "an account weight has no account or reason";
    const configured = typeof w.configured === "number" ? w.configured : null;
    weights.push({
      account: names.get(w.account) ?? w.account,
      configured,
      reason: w.reason,
    });
  }
  return weights;
}

/** The account weights of every receipt of a tick that started in the window. */
export function readTicks(
  root: string,
  window: CapacityWindow,
  names: ReadonlyMap<string, string>,
  unread: UnreadLog,
): TickWeights[] {
  const ticks: TickWeights[] = [];
  for (const path of receiptPathsSince(window.sinceMs, root)) {
    const receipt = receiptOrWhy(path);
    if (typeof receipt === "string") {
      unread.add("receipts", path, receipt);
      continue;
    }
    const started = storedMs(receipt.startedAt);
    if (started === null) {
      unread.add("receipts", path, "its start time does not read");
      continue;
    }
    if (started < window.sinceMs || started >= window.untilMs) continue;
    if (receipt.accountWeights === undefined) continue;
    const weights = weightsOf(receipt.accountWeights, names);
    if (typeof weights === "string") unread.add("receipts", path, weights);
    else ticks.push({ weights });
  }
  return ticks;
}
