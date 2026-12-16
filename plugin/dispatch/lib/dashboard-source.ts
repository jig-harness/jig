/**
 * Source interface for `jig dispatch dashboard` (`dashboard.ts`): either the
 * host's own SQLite state database (`localDashboardSource`) or a hub's
 * `/feed` endpoint (`dashboard-hub-source.ts`).
 *
 * The HTTP views API between the dashboard page and its server stays
 * identical across both sources.
 */
import {
  HEALTH_WINDOWS,
  type HealthDaySpan,
  type HealthWindow,
  type LineHealth,
  type LineHealthHost,
  lineHealth,
} from "../../shared/line-health.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { workersDirectory } from "./capacity-workers.ts";
import type {
  LineHost,
  LineSnapshot,
  RowsAnswer,
  StateAnswer,
} from "./dashboard-contract.ts";
import { queryLog } from "./dashboard-log.ts";
import { type DashboardPr, prReader } from "./dashboard-pr.ts";
import {
  filterStateAnswerForViewer,
  findViewerScope,
  viewerAllowsRepo,
  type ViewerScope,
  viewerSeesFleetResources,
} from "./dashboard-viewer-scope.ts";
import { dateIn, hostTimeZone, midnightIn } from "./host-time.ts";
import { readLine, readLineReceipt, stateAnswer } from "./line-store.ts";
import { type LogRow, parseLine } from "./log.ts";
import { existingStateDb } from "./state.ts";
import {
  readScoreboard,
  type ScoreboardAnswer,
  scoreboardOf,
} from "./scoreboard.ts";

export interface ReceiptRecord {
  readonly runId: string;
  readonly receipt: string;
}

/** One long-poll change wake answer from a hub-backed dashboard source (`GET /changes`). */
export interface ChangesAnswer {
  readonly changed: boolean;
  readonly reset: boolean;
  readonly cursor: string;
}

/**
 * `viewer` scopes the answer by that viewer's grant when the source was given
 * grants; a source without grants answers for the whole database.
 */
export interface DashboardSource {
  state(
    nowMs: number,
    viewer: string | null,
  ): Promise<Outcome<StateAnswer, string>> | Outcome<StateAnswer, string>;
  /** Optional long-poll wake on hub `change_log` or host report advances (`GET /changes`). */
  waitForChange?(
    since: string,
    waitMs: number,
    viewer: string | null,
    signal?: AbortSignal,
  ): Promise<Outcome<ChangesAnswer, string>>;
  rows(
    params: URLSearchParams,
    nowMs: number,
    viewer: string | null,
  ): Promise<Outcome<RowsAnswer, string>> | Outcome<RowsAnswer, string>;
  scoreboard(
    params: URLSearchParams,
    nowMs: number,
    viewer: string | null,
  ):
    | Promise<Outcome<ScoreboardAnswer, string>>
    | Outcome<ScoreboardAnswer, string>;
  health(
    params: URLSearchParams,
    nowMs: number,
    viewer: string | null,
  ): Promise<Outcome<LineHealth, string>> | Outcome<LineHealth, string>;
  receipt(
    run: string | null,
    host: string | null,
    viewer: string | null,
  ):
    | Promise<Outcome<ReceiptRecord | null, string>>
    | Outcome<ReceiptRecord | null, string>;
  readPr(
    repo: string,
    pr: string,
    viewer: string | null,
  ): Promise<DashboardPr | null>;
}

function shownTimeZone(root: string): string {
  const line = readLine(root);
  return (line.ok ? line.value?.timeZone : undefined) ?? hostTimeZone();
}

function resolveScope(
  grants: readonly ViewerScope[] | undefined,
  viewer: string | null,
): Outcome<ViewerScope | undefined, string> {
  if (grants === undefined) return ok(undefined);
  if (viewer === null)
    return failed(
      "viewer-required",
      "no viewer identity was provided for this dashboard",
    );
  if (viewer === "")
    return failed(
      "viewer-ambiguous",
      "conflicting viewer identity headers were supplied",
    );
  const scope = findViewerScope(grants, viewer);
  if (scope === null)
    return failed(
      "viewer-refused",
      `viewer ${viewer} is not granted access to this dashboard`,
    );
  return ok(scope);
}

/** Local SQLite-backed source for a single host's dashboard, with optional server-side viewer-grant enforcement. */
export function localDashboardSource(
  root: string,
  readPrImpl?: ReturnType<typeof prReader>,
  liveWorkers = true,
  viewerGrants?: readonly ViewerScope[],
): DashboardSource {
  const fetchPr = readPrImpl ?? prReader(root);
  return {
    // A live source reads the workers beside this root; a snapshot source has
    // no live leases to overlay, so it passes none.
    state: (nowMs, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      const answer = stateAnswer(
        nowMs,
        root,
        liveWorkers ? workersDirectory(root) : null,
      );
      if (!answer.ok || scope.value === undefined) return answer;
      return ok(filterStateAnswerForViewer(answer.value, scope.value));
    },
    rows: (params, nowMs, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      return attempt("log-unreadable", "the outcome log cannot be read", () =>
        queryLog(params, nowMs, root, shownTimeZone(root), scope.value),
      );
    },
    health: (params, nowMs, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      const line = readLine(root);
      // The log's figures still stand without the line, so the answer carries
      // the failure as a gap, and the log its cause.
      if (!line.ok)
        console.error(
          `jig dispatch dashboard: ${line.failure.code}: ${line.failure.reason}`,
          line.failure.cause ?? "",
        );
      return attempt("log-unreadable", "the outcome log cannot be read", () =>
        localHealth(
          params,
          nowMs,
          shownTimeZone(root),
          root,
          line,
          scope.value,
        ),
      );
    },
    scoreboard: (params, nowMs, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      if (scope.value !== undefined && !viewerSeesFleetResources(scope.value))
        return failed(
          "scoreboard-refused",
          "the scoreboard compares the Jig releases the hosts ran, so only a viewer with fleet visibility reads it",
        );
      if (scope.value === undefined) {
        const line = readLine(root);
        return attempt("log-unreadable", "the outcome log cannot be read", () =>
          readScoreboard(params, nowMs, root, line.ok ? line.value : null),
        );
      }
      const window = params.get("window") === "30d" ? "30d" : "7d";
      const days = window === "30d" ? 30 : 7;
      const fromMs = nowMs - days * 86_400_000;
      return attempt("log-unreadable", "the outcome log cannot be read", () => {
        const range = new URLSearchParams({
          from: isoFromMs(fromMs - 14 * 86_400_000),
          to: isoFromMs(nowMs),
        });
        const queried = queryLog(
          range,
          nowMs,
          root,
          shownTimeZone(root),
          scope.value,
        );
        const line = readLine(root);
        const activeScope = scope.value;
        const slots =
          line.ok &&
          line.value !== null &&
          activeScope !== undefined &&
          viewerSeesFleetResources(activeScope)
            ? line.value.accounts.reduce((sum, a) => sum + a.cap, 0)
            : null;
        return scoreboardOf(
          queried.rows,
          window,
          fromMs,
          nowMs,
          slots,
          queried.truncated,
        );
      });
    },
    receipt: (_run, _host, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return scope;
      if (scope.value !== undefined && !viewerSeesFleetResources(scope.value))
        return failed(
          "viewer-refused",
          "tick receipts require owner/fleet visibility",
        );
      return readLineReceipt(root);
    },
    readPr: async (repo, pr, viewer) => {
      const scope = resolveScope(viewerGrants, viewer);
      if (!scope.ok) return null;
      if (scope.value !== undefined && !viewerAllowsRepo(scope.value, repo))
        return null;
      return fetchPr(repo, pr);
    },
  };
}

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

/** The rows the figures read from the log under `root`, scoped to `scope`'s granted repositories when a grant applies: every row an outcome class names, which a delegated merge that went through is too. */
function healthRows(
  query: HealthQuery,
  root: string,
  scope: ViewerScope | undefined,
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
  const readable = parsed.filter((row): row is LogRow => row !== null);
  return {
    rows:
      scope === undefined
        ? readable
        : readable.filter((row) => viewerAllowsRepo(scope, row.repo)),
    truncated: found.length > MAX_ROWS,
    rowsUnread: parsed.length - readable.length,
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

/** `GET /health` of one host, over the log under `root`, scoped to `scope`'s grant when one applies. A line that could not be read leaves the host's slots unknown for that reason, which is not the one of a host no tick has written a line for. */
function localHealth(
  params: URLSearchParams,
  nowMs: number,
  timeZone: string,
  root: string,
  line: Outcome<LineSnapshot | null>,
  scope: ViewerScope | undefined,
): LineHealth {
  const query = healthQuery(params, nowMs, timeZone);
  const fleet = scope === undefined || viewerSeesFleetResources(scope);
  return lineHealth({
    ...query,
    ...healthRows(query, root, scope),
    hosts: line.ok && line.value !== null ? [thisHost(line.value, nowMs)] : [],
    capacityWithheld: !fleet,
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
