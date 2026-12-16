/**
 * `GET /health`: the Health view's figures over yesterday, 7 days or 14 days
 * (`shared/line-health.ts` computes them). It reads the outcome log and what
 * the hosts last said of their slots, and nothing on the forge or a tracker.
 * It is an answer of its own, so `GET /state`, which every open page polls,
 * does not carry a fortnight of figures.
 *
 * The windows end now: 7 and 14 days count today as the last of their days,
 * and `yesterday` is the one whole day before it, on the host's clock.
 */
import {
  HEALTH_WINDOWS,
  type HealthDaySpan,
  type HealthWindow,
  type LineHealth,
  type LineHealthHost,
  lineHealth,
} from "../../shared/line-health.ts";
import type { Outcome } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import type { LineHost, LineSnapshot } from "./dashboard-contract.ts";
import { dateIn, midnightIn } from "./host-time.ts";
import { type LogRow, parseLine } from "./log.ts";
import { existingStateDb } from "./state.ts";

const DAY_MS = 86_400_000;

/** How far before the window a merge's pickup is looked for; an earlier one counts as missing. */
const PICKUP_LOOKBACK_DAYS = 14;

/** The most rows one request reads, newest first; an older tail is dropped and the answer says so. */
const MAX_ROWS = 50_000;

/** What one request for the figures asks. */
export interface HealthQuery {
  window: HealthWindow;
  days: HealthDaySpan[];
  /** The span of the rows to read, which reaches before the window for the pickups. */
  fromMs: number;
  toMs: number;
}

/** The query a request names: 7 days unless it names another window. */
export function healthQuery(
  params: URLSearchParams,
  nowMs: number,
  timeZone: string,
): HealthQuery {
  const named = params.get("window")?.trim();
  const window = HEALTH_WINDOWS.find((w) => w === named) ?? "7d";
  const [first, last] =
    window === "yesterday" ? [-1, -1] : [window === "14d" ? -13 : -6, 0];
  const days = Array.from({ length: last - first + 1 }, (_, i) => {
    const fromMs = midnightIn(timeZone, nowMs, first + i);
    return {
      day: dateIn(timeZone, fromMs),
      fromMs,
      toMs: Math.min(midnightIn(timeZone, nowMs, first + i + 1), nowMs),
    };
  });
  return {
    window,
    days,
    fromMs: (days[0]?.fromMs ?? nowMs) - PICKUP_LOOKBACK_DAYS * DAY_MS,
    toMs: nowMs,
  };
}

/** The rows the figures read from the log under `root`: every row an outcome class names, which a delegated merge that went through is too. */
function healthRows(
  query: HealthQuery,
  root: string,
): { rows: LogRow[]; truncated: boolean; rowsUnread: number } {
  const db = existingStateDb(root);
  if (db === null) return { rows: [], truncated: false, rowsUnread: 0 };
  const found = db
    .query<{ row: string }, [number, number, number]>(
      `SELECT row FROM log
       WHERE at_ms >= ? AND at_ms <= ? AND bucket NOT LIKE 'event: %'
       ORDER BY at_ms DESC, seq DESC LIMIT ?`,
    )
    .all(query.fromMs, query.toMs, MAX_ROWS + 1);
  const parsed = found
    .slice(0, MAX_ROWS)
    .reverse()
    .map((entry) => parseLine(entry.row));
  const rows = parsed.filter((row): row is LogRow => row !== null);
  return {
    rows,
    truncated: found.length > MAX_ROWS,
    rowsUnread: parsed.length - rows.length,
  };
}

/** This host as its own line says it: its slots count only while the line is current. */
function thisHost(line: LineSnapshot, nowMs: number): LineHealthHost {
  const sum = (figure: "held" | "cap") =>
    line.accounts.reduce((total, account) => total + account[figure], 0);
  return {
    host: "local",
    name: "this host",
    current:
      nowMs <= parseMs(line.startedAt) + line.intervalMs + line.longestTickMs,
    busy: sum("held"),
    slots: sum("cap"),
    lastReportAt: line.finishedAt,
  };
}

/** `GET /health` of one host, over the log under `root`. A line that could not be read leaves the host's slots unknown for that reason, which is not the one of a host no tick has written a line for. */
export function localHealth(
  params: URLSearchParams,
  nowMs: number,
  timeZone: string,
  root: string,
  line: Outcome<LineSnapshot | null>,
): LineHealth {
  const query = healthQuery(params, nowMs, timeZone);
  return lineHealth({
    ...query,
    ...healthRows(query, root),
    hosts: line.ok && line.value !== null ? [thisHost(line.value, nowMs)] : [],
    ...(line.ok
      ? {}
      : {
          hostsUnread: `this host's newest line could not be read: ${line.failure.reason}`,
        }),
  });
}

/** `GET /health` of the hosts a hub let its viewer read, narrowed to one host when the request names it. */
export function hubHealthFigures(input: {
  query: HealthQuery;
  rows: readonly LogRow[];
  truncated: boolean;
  rowsUnread?: number;
  hosts: readonly Pick<
    LineHost,
    "host" | "name" | "health" | "capacity" | "lastReportAt"
  >[];
  host: string | null;
  /** Whether the viewer may read what the hosts run. */
  fleet: boolean;
}): LineHealth {
  const { query, rows, truncated, rowsUnread, host, fleet } = input;
  return lineHealth({
    ...query,
    rows,
    truncated,
    ...(rowsUnread === undefined ? {} : { rowsUnread }),
    capacityWithheld: !fleet,
    hosts: input.hosts
      .filter((entry) => host === null || entry.host === host)
      .map((entry) => ({
        host: entry.host,
        name: entry.name,
        current: entry.health === "green",
        busy: entry.capacity?.busy ?? null,
        slots: entry.capacity?.slots ?? null,
        lastReportAt: entry.lastReportAt,
      })),
  });
}
