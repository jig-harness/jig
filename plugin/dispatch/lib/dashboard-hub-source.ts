/**
 * Hub-backed `DashboardSource` (`dashboard-source.ts`): reads the hub's
 * `/feed` endpoint over its Unix socket or private-network front URL and
 * folds every enrolled host's projections into the dashboard's standard
 * `StateAnswer`, `RowsAnswer`, `ScoreboardAnswer` and receipt responses
 * ([design/control-plane.md § One view of every host](../../../design/control-plane.md#one-view-of-every-host)).
 *
 * Every request carries a 10-second deadline and the per-request viewer
 * identity (`X-Jig-Viewer`), so the hub filters every answer by that
 * viewer's grant.
 */
import { lstatSync, readFileSync } from "node:fs";
import {
  type FeedHostInfo,
  foldHubSnapshot,
  type HostRepoProjection,
} from "../../hub/core/feed-fold.ts";
import type { ViewerRepositories } from "../../hub/core/feed-grants.ts";
import type { HealthReport } from "../../hub/core/health.ts";
import {
  FRONT_SECRET_HEADER,
  VIEWER_HEADER,
} from "../../hub/process/listeners.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { HUB_SCHEMA } from "../../shared/records/registry-hub.ts";
import type { DashboardHub } from "./dashboard-config.ts";
import type { RowsAnswer, StateAnswer } from "./dashboard-contract.ts";
import { healthQuery, hubHealthFigures } from "./dashboard-source.ts";
import { type LogFilter, parseFilter } from "./dashboard-log.ts";
import type {
  ChangesAnswer,
  DashboardSource,
  ReceiptRecord,
} from "./dashboard-source.ts";
import { hostTimeZone } from "./host-time.ts";
import { type LogRow, OUTCOME_CLASSES } from "./log.ts";
import { NOTICES_READ } from "./notices-read.ts";
import { scoreboardOf } from "./scoreboard.ts";

const FEED_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;
const HIDDEN_BUCKET = `event: ${NOTICES_READ}`;

interface FeedWireAnswer<T> {
  ok: boolean;
  value?: T;
  failure?: { code?: string; reason?: string };
  error?: { code?: string; reason?: string };
}

interface FeedSnapshotValue {
  at: number;
  foldVersion: number;
  cursor: string;
  hosts: FeedHostInfo[];
  projections: HostRepoProjection[];
  health: HealthReport;
  /** Whose grant filtered the answer; absent from a hub that does not say. */
  viewer?: { id: string; repositories: ViewerRepositories };
}

interface FeedLogRowsValue {
  /** Whose grant filtered the rows; absent from a hub that does not say, which withholds nothing from them. */
  viewer?: { id: string; repositories: ViewerRepositories };
  rows: LogRow[];
  total: number;
  truncated: boolean;
}

interface FeedCapacityValue {
  viewer?: { id: string; repositories: ViewerRepositories };
  hosts: Array<
    FeedHostInfo & {
      capacity?: import("./line-evidence-contract.ts").HostCapacity;
    }
  >;
}

interface FeedReceiptValue {
  host: string;
  hostName: string;
  runId: string;
  startedAt: string;
  finishedAt: string;
  completed: boolean;
  apply: boolean;
  exitStatus: number;
  release?: string;
  repos: unknown[];
}

interface FeedChangesValue {
  reset: boolean;
  cursor: string;
  records: unknown[];
  projections: HostRepoProjection[];
}

function readSecret(file: string | undefined): Outcome<string | null, string> {
  if (file === undefined) return ok(null);
  // lstat, not stat: a link here could name another file of this user, whose
  // content would then be sent to the hub as the secret.
  const stats = attempt(
    "hub-secret-unreadable",
    `cannot stat hub feed secret ${file}`,
    () => lstatSync(file),
  );
  if (!stats.ok) return stats;
  if (!stats.value.isFile())
    return failed(
      "hub-secret-permissions",
      `hub feed secret ${file} must be a regular file, not a link`,
    );
  const uid = process.getuid?.();
  if (uid !== undefined && stats.value.uid !== uid)
    return failed(
      "hub-secret-permissions",
      `hub feed secret ${file} must be owned by the user the dashboard runs as`,
    );
  if (process.platform !== "win32" && (stats.value.mode & 0o077) !== 0)
    return failed(
      "hub-secret-permissions",
      `hub feed secret ${file} must not be readable by group or other users (chmod 600)`,
    );
  const content = attempt(
    "hub-secret-unreadable",
    `cannot read hub feed secret ${file}`,
    () => readFileSync(file, "utf8").trim(),
  );
  if (!content.ok) return content;
  if (content.value === "")
    return failed("hub-secret-empty", `hub feed secret ${file} is empty`);
  return content;
}

function feedTargetUrl(config: DashboardHub): string {
  // The host name is a placeholder: the request goes over the Unix socket.
  if (config.socket !== undefined) return "http://localhost/feed";
  let url = config.url ?? "";
  while (url.endsWith("/")) url = url.slice(0, -1);
  return url.endsWith("/feed") ? url : `${url}/feed`;
}

function unwrapFeedAnswer<T>(
  response: Response,
  body: FeedWireAnswer<T>,
): Outcome<T, string> {
  if (response.ok && body.ok === true && body.value !== undefined)
    return ok(body.value);
  const err = body.failure ?? body.error;
  return failed(
    typeof err?.code === "string" ? err.code : "hub-failed",
    typeof err?.reason === "string"
      ? err.reason
      : `hub source feed returned HTTP ${response.status}`,
  );
}

async function callHubFeed<T>(
  config: DashboardHub,
  op: string,
  params: Record<string, unknown>,
  viewer: string | null,
  options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
): Promise<Outcome<T, string>> {
  if (viewer === null)
    return failed(
      "viewer-required",
      "no viewer identity was provided for the hub source feed",
    );
  if (viewer === "")
    return failed(
      "viewer-ambiguous",
      "conflicting viewer identity headers were supplied",
    );
  const secret = readSecret(config.secretFile);
  if (!secret.ok) return secret;

  // The front secret vouches for the viewer header, so this request carries
  // only what is composed here; never relay an inbound request's headers.

  const headers: Record<string, string> = {
    "content-type": "application/json",
    [VIEWER_HEADER]: viewer,
  };
  if (secret.value !== null) headers[FRONT_SECRET_HEADER] = secret.value;

  const deadline = AbortSignal.timeout(options?.timeoutMs ?? FEED_TIMEOUT_MS);
  const signal =
    options?.signal === undefined
      ? deadline
      : AbortSignal.any([options.signal, deadline]);

  const init: RequestInit & { unix?: string } = {
    method: "POST",
    headers,
    body: JSON.stringify({ op, params }),
    signal,
    ...(config.socket !== undefined ? { unix: config.socket } : {}),
  };

  let response: Response;
  try {
    response = await fetch(feedTargetUrl(config), init);
  } catch (cause) {
    return failed(
      "hub-unreachable",
      `cannot reach the hub source feed (${config.socket ?? config.url})`,
      cause,
    );
  }

  let body: FeedWireAnswer<T>;
  try {
    body = (await response.json()) as FeedWireAnswer<T>;
  } catch (cause) {
    return failed(
      "hub-unreadable",
      `hub source feed returned unreadable JSON (HTTP ${response.status})`,
      cause,
    );
  }
  return unwrapFeedAnswer(response, body);
}

function rowBucket(row: LogRow): string {
  if (row.kind === "ended") return row.class;
  return row.class ?? `event: ${row.event}`;
}

function matchesCommonFields(row: LogRow, filter: LogFilter): boolean {
  const ms = parseMs(row.at);
  if (Number.isFinite(ms) && (ms < filter.fromMs || ms > filter.toMs))
    return false;
  if (filter.repo !== undefined && row.repo !== filter.repo) return false;
  if (filter.stage !== undefined && row.stage !== filter.stage) return false;
  if (filter.account !== undefined && row.account !== filter.account)
    return false;
  if (filter.target !== undefined && row.target !== filter.target) return false;
  if (
    filter.reason !== undefined &&
    !row.reason.toLowerCase().includes(filter.reason.toLowerCase())
  )
    return false;
  return true;
}

function matchesEndedFields(row: LogRow, filter: LogFilter): boolean {
  const cause = row.kind === "ended" ? (row.cause ?? null) : null;
  if (filter.cause !== undefined && cause !== filter.cause) return false;
  const by = row.kind === "ended" ? (row.by ?? "none") : null;
  if (filter.by !== undefined && by !== filter.by) return false;
  return true;
}

function matchesFilter(
  row: LogRow,
  filter: LogFilter,
  includeClass: boolean,
): boolean {
  if (!matchesCommonFields(row, filter) || !matchesEndedFields(row, filter))
    return false;
  const bucket = rowBucket(row);
  if (bucket === HIDDEN_BUCKET && filter.class !== HIDDEN_BUCKET) return false;
  return !(
    includeClass &&
    filter.class !== undefined &&
    bucket !== filter.class
  );
}

function buildRowsAnswer(
  allRows: readonly LogRow[],
  filter: LogFilter,
  truncated: boolean,
): RowsAnswer {
  const counts: Record<string, number> = {};
  const kept: LogRow[] = [];
  const repos = new Set<string>();
  const stages = new Set<string>();
  const accounts = new Set<string>();
  const buckets = new Set<string>(OUTCOME_CLASSES);
  const causes = new Set<string>();
  const bys = new Set<string>();

  for (const row of allRows) {
    repos.add(row.repo);
    stages.add(row.stage);
    // A row whose account this viewer may not read names none.
    if (row.account) accounts.add(row.account);
    const bucket = rowBucket(row);
    buckets.add(bucket);
    if (row.kind === "ended") {
      if (row.cause) causes.add(row.cause);
      bys.add(row.by ?? "none");
    }
    if (matchesFilter(row, filter, false)) {
      counts[bucket] = (counts[bucket] ?? 0) + 1;
      if (matchesFilter(row, filter, true)) kept.push(row);
    }
  }

  return {
    window: filter.window,
    from: isoFromMs(filter.fromMs),
    to: isoFromMs(filter.toMs),
    counts,
    total: kept.length,
    rows: kept,
    truncated,
    options: {
      repo: [...repos].sort((a, b) => a.localeCompare(b)),
      stage: [...stages].sort((a, b) => a.localeCompare(b)),
      account: [...accounts].sort((a, b) => a.localeCompare(b)),
      class: [...buckets],
      cause: [...causes].sort((a, b) => a.localeCompare(b)),
      by: [...bys].sort((a, b) => a.localeCompare(b)),
    },
    recurring: [],
    logHasRows: allRows.length > 0,
  };
}

/** Hub-sourced `DashboardSource` reading every enrolled host through `/feed`. */
export function hubDashboardSource(
  config: DashboardHub,
  pluginVersion: string | null = null,
): DashboardSource {
  const tz = hostTimeZone();
  return {
    async state(nowMs, viewer) {
      const snap = await callHubFeed<FeedSnapshotValue>(
        config,
        "snapshot",
        {},
        viewer,
      );
      if (!snap.ok) return snap;
      const outcomes = await callHubFeed<FeedLogRowsValue>(
        config,
        "log.rows",
        { fromMs: nowMs - 14 * DAY_MS, toMs: nowMs },
        viewer,
      );
      if (!outcomes.ok) return outcomes;
      const viewerScope =
        snap.value.viewer === undefined
          ? undefined
          : {
              viewer: snap.value.viewer.id,
              repositories: snap.value.viewer.repositories,
            };
      const line = foldHubSnapshot({
        hosts: snap.value.hosts,
        projections: snap.value.projections,
        health: snap.value.health,
        outcomes: outcomes.value.rows,
        nowMs,
        timeZone: tz,
        ...(viewerScope === undefined ? {} : { viewerScope }),
      });
      return ok<StateAnswer>({
        now: isoFromMs(nowMs),
        timeZone: tz,
        plugin: pluginVersion ?? line?.plugin ?? null,
        schema: HUB_SCHEMA,
        line,
        ...(snap.value.cursor ? { cursor: snap.value.cursor } : {}),
      });
    },

    async waitForChange(since, waitMs, viewer, signal) {
      const clamped = Math.max(0, Math.min(Math.floor(waitMs), 25_000));
      const res = await callHubFeed<FeedChangesValue>(
        config,
        "changes",
        { since, waitMs: clamped },
        viewer,
        {
          timeoutMs: clamped + FEED_TIMEOUT_MS,
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (!res.ok) return res;
      const changed =
        res.value.reset ||
        res.value.records.length > 0 ||
        res.value.projections.length > 0;
      return ok<ChangesAnswer>({
        changed,
        reset: res.value.reset,
        cursor: res.value.cursor,
      });
    },

    async rows(params, nowMs, viewer) {
      const filter = parseFilter(params, nowMs, tz);
      const res = await callHubFeed<FeedLogRowsValue>(
        config,
        "log.rows",
        {
          fromMs: filter.fromMs,
          toMs: filter.toMs,
          ...(filter.repo === undefined ? {} : { repo: filter.repo }),
          ...(params.get("host") === null ? {} : { host: params.get("host") }),
        },
        viewer,
      );
      if (!res.ok) return res;
      return ok(buildRowsAnswer(res.value.rows, filter, res.value.truncated));
    },

    async scoreboard(params, nowMs, viewer) {
      const window = params.get("window") === "30d" ? "30d" : "7d";
      const days = window === "30d" ? 30 : 7;
      const fromMs = nowMs - days * DAY_MS;
      const res = await callHubFeed<FeedLogRowsValue>(
        config,
        "log.rows",
        { fromMs: fromMs - 14 * DAY_MS, toMs: nowMs },
        viewer,
      );
      if (!res.ok) return res;
      const reader = res.value.viewer;
      if (reader === undefined || reader.repositories !== "all")
        return failed(
          "scoreboard-refused",
          "the scoreboard compares the Jig releases the hosts ran, so only a viewer granted `all` reads it",
        );
      return ok(
        scoreboardOf(
          res.value.rows,
          window,
          fromMs,
          nowMs,
          null,
          res.value.truncated,
        ),
      );
    },

    async health(params, nowMs, viewer) {
      const query = healthQuery(params, nowMs, tz);
      const host = params.get("host")?.trim() || null;
      const capacity = await callHubFeed<FeedCapacityValue>(
        config,
        "host.capacity",
        host === null ? {} : { host },
        viewer,
      );
      if (!capacity.ok) return capacity;
      const { hosts, viewer: reader } = capacity.value;
      const log = await callHubFeed<FeedLogRowsValue>(
        config,
        "log.rows",
        {
          fromMs: query.fromMs,
          toMs: query.toMs,
          ...(host === null ? {} : { host }),
        },
        viewer,
      );
      if (!log.ok) return log;
      return ok(
        hubHealthFigures({
          query,
          rows: log.value.rows,
          truncated: log.value.truncated,
          hosts: hosts
            .filter((entry) => host === null || entry.host === host)
            .map((entry) => ({
              host: entry.host,
              name: entry.name,
              health: entry.health,
              ...(entry.capacity == null ? {} : { capacity: entry.capacity }),
              lastReportAt:
                entry.lastReportAt === null
                  ? null
                  : isoFromMs(entry.lastReportAt),
            })),
          host,
          fleet: reader !== undefined && reader.repositories === "all",
        }),
      );
    },

    async receipt(run, host, viewer) {
      if (run === null || run.trim() === "") return ok(null);
      // Run ids from a multi-host LineSnapshot may carry `<host>:<runId>`.
      let targetHost = host;
      let targetRun = run.trim();
      const colon = targetRun.indexOf(":");
      if (targetHost === null && colon > 0 && colon < targetRun.length - 1) {
        targetHost = targetRun.slice(0, colon);
        targetRun = targetRun.slice(colon + 1);
      }
      const res = await callHubFeed<FeedReceiptValue>(
        config,
        "receipt.get",
        {
          run: targetRun,
          ...(targetHost === null ? {} : { host: targetHost }),
        },
        viewer,
      );
      if (!res.ok) {
        if (res.failure.code === "no-receipt") return ok(null);
        return res;
      }
      return ok<ReceiptRecord>({
        runId: res.value.runId,
        receipt: JSON.stringify(res.value),
      });
    },

    async readPr() {
      // A hub dashboard server holds no forge credential of its own.
      return null;
    },
  };
}
