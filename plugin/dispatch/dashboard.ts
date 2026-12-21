/**
 * `jig dispatch dashboard [--port <n>]`: the page over what the dispatcher
 * recorded, served while the command runs. The page (`dashboard-page/`, built
 * from `dashboard/`) reads the line
 * the newest tick wrote (`GET /state`, `lib/line-store.ts`) and the outcome log
 * (`GET /rows`, `lib/dashboard-log.ts`), a scoreboard by release over that
 * log (`GET /scoreboard`, `lib/scoreboard.ts`), the Health view's figures
 * over it (`GET /health`, `lib/dashboard-health.ts`) and the live checks
 * (`GET /checks`). `GET /capacity` reads local dispatch and worker consumption.
 * Current PR state is read separately
 * through `GET /pr`, cached for a minute with bounded forge concurrency.
 * Each snapshot or log read answers with its value or a
 * coded failure; the one catch around them is the defect boundary, so a bug
 * reaches the log with its stack and the page with its code alone. The
 * database's WAL mode lets it read while a tick writes. A card's Send posts a
 * person's answer from their browser to GitHub with their own token, which
 * never reaches this server. The one route that leads to a write is the act
 * route (`lib/dashboard-acts.ts`): only on the private socket, only when the
 * machine file sets `dashboard.acts`, it hands a granted person's confirmed
 * act to `jig send`, the writer, and appends each act and refusal to its act
 * log. Without that setting nothing is written to disk.
 *
 * It listens on the address the machine file names (`dashboard.listen`),
 * which must lie in the private or loopback ranges (`lib/listen.ts`), so a
 * phone on the host's private network reaches it and nothing else does.
 * The URL it prints carries a token minted at start; a request without it
 * is refused, since these records name repositories, items and accounts.
 * A machine file that sets `dashboard.require_token: false` on a loopback
 * address serves without one, for a front on the host (Tailscale Serve, a
 * reverse proxy) that authenticates each person before the request arrives.
 * With `dashboard.socket` it also listens on a Unix socket created mode 0600
 * (`dashboard-socket.ts`), which a private-network front targets: the same
 * routes and the same refusals, with no token and no `Host` check, since
 * only its owner and root can open the socket and no browser can; with
 * `dashboard.acts`, the act route's paths besides.
 * The page names a web app manifest, its icons and a cache-safe service worker
 * (`GET /manifest.webmanifest`, `GET /icons/*`, `GET /sw.js`), which a phone's
 * browser reads to offer the page as an app.
 * They are static, and answer under the same checks as the rest: an installed
 * app starts at `/`, which only a server without a token can open, so one
 * that asks for a token is not offered for install and never registers `/sw.js`.
 * The foreground command prints its URL and stops with Ctrl-C. The optional
 * retry timer (`dashboard-install.ts`) serves through the same reader, with
 * its URL in an owner-only access record rather than scheduler output.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import { attempt, failed, type Outcome } from "../shared/outcome.ts";
import {
  type CapacityReader,
  localCapacityReader,
} from "./lib/dashboard-capacity.ts";
import type { Answer, RowsAnswer } from "./lib/dashboard-contract.ts";
import type { DashboardHub } from "./lib/dashboard-config.ts";
import { hubDashboardSource } from "./lib/dashboard-hub-source.ts";
import type { prReader } from "./lib/dashboard-pr.ts";
import { queryLog } from "./lib/dashboard-log.ts";
import {
  type DashboardSource,
  localDashboardSource,
} from "./lib/dashboard-source.ts";
import {
  filterLineHealthForViewer,
  filterStateAnswerForViewer,
  findViewerScope,
  publicLogRow,
  type ViewerScope,
  viewerAllowsRepo,
  viewerSeesFleetResources,
} from "./lib/dashboard-viewer-scope.ts";
import { hostTimeZone } from "./lib/host-time.ts";
import { currentMs } from "../shared/time.ts";
import { readLine } from "./lib/line-store.ts";
import { authorityAllowed, isLoopback, type Listen } from "./lib/listen.ts";
import { readInPlace } from "../shared/records/db.ts";
import { existingStateDb, statePath } from "./lib/state.ts";
import { bindSocket } from "./dashboard-socket.ts";
import {
  ACT_PATHS,
  type ActSettings,
  type ActsOptions,
  actRoute,
} from "./lib/dashboard-acts.ts";
import { stopActChildren } from "./lib/dashboard-act-send.ts";
import { stateRoot } from "./receipts.ts";
import { DEFAULT_PORT } from "./lib/command-constants.ts";

export { DEFAULT_PORT };

/** Below this a body is sent as it is: compressing it saves nothing. */
const COMPRESS_FROM_BYTES = 1024;

/** The one other origin the page may call: GitHub's API, for Send. */
const GITHUB_API = "https://api.github.com";

/** The page's built files, beside this file. */
const PAGE_DIR = join(import.meta.dir, "dashboard-page");

type AppFileSpec = {
  file: string;
  type: string;
  cacheControl: string;
  extraHeaders?: Record<string, string>;
};

const pngAsset = (file: string): AppFileSpec => ({
  file,
  type: "image/png",
  cacheControl: "private, max-age=3600",
});

/** The files that make the page installable, by the path each is served at. */
const APP_FILES: Record<string, AppFileSpec> = {
  "/manifest.webmanifest": {
    file: "manifest.webmanifest",
    type: "application/manifest+json; charset=utf-8",
    cacheControl: "no-store",
  },
  "/sw.js": {
    file: "sw.bundle",
    type: "text/javascript; charset=utf-8",
    cacheControl: "no-store",
    extraHeaders: {
      "service-worker-allowed": "/",
      "content-security-policy": "default-src 'none'; connect-src 'self'",
    },
  },
  "/icons/icon-192.png": pngAsset("icons/icon-192.png"),
  "/icons/icon-512.png": pngAsset("icons/icon-512.png"),
  "/icons/icon-maskable-512.png": pngAsset("icons/icon-maskable-512.png"),
  "/icons/apple-touch-icon.png": pngAsset("icons/apple-touch-icon.png"),
};

/** The zone every time is shown in: the host's, as its newest tick recorded it, since this server may run on a copy of its database. */
function shownTimeZone(root: string): string {
  const line = readLine(root);
  return (line.ok ? line.value?.timeZone : undefined) ?? hostTimeZone();
}

/** What `GET /checks` answers with: the live-check report, as the Records lane's reader returns it. */
export type ChecksReader = () => Outcome<unknown, string>;

/** The reader until the live-check report is on the main branch. */
const NO_CHECKS: ChecksReader = () =>
  failed(
    "checks-unavailable",
    "this release has no live-check report to serve",
  );

/** The reads that take no more than the request's query and viewer, by path. */
function readsOf(
  source: DashboardSource,
  now: () => number,
  readCapacity: CapacityReader,
  readChecks: ChecksReader = NO_CHECKS,
  viewerGrants?: readonly ViewerScope[],
): Record<
  string,
  (
    url: URL,
    viewer: string | null,
  ) => Promise<Outcome<unknown, string>> | Outcome<unknown, string>
> {
  const enforceCapacity = (viewer: string | null) => {
    if (viewerGrants === undefined) return readCapacity(now());
    if (viewer === null)
      return failed(
        "viewer-required",
        "no viewer identity was provided for capacity",
      );
    if (viewer === "")
      return failed(
        "viewer-ambiguous",
        "conflicting viewer identity headers were supplied",
      );
    const scope = findViewerScope(viewerGrants, viewer);
    if (scope === null || !viewerSeesFleetResources(scope))
      return failed(
        "viewer-refused",
        "capacity telemetry requires owner/fleet visibility",
      );
    return readCapacity(now());
  };
  return {
    "/state": (_url, viewer) => source.state(now(), viewer),
    "/rows": (url, viewer) => source.rows(url.searchParams, now(), viewer),
    "/scoreboard": (url, viewer) =>
      source.scoreboard(url.searchParams, now(), viewer),
    "/health": (url, viewer) => source.health(url.searchParams, now(), viewer),
    "/checks": () => readChecks(),
    "/capacity": (_url, viewer) => enforceCapacity(viewer),
  };
}

/** Extracts the front-asserted viewer on the dashboard's private Unix socket; `""` on conflict, `null` when absent. */
function socketViewer(request: Request): string | null {
  const ts =
    request.headers.get("tailscale-user-login")?.trim().toLowerCase() ?? "";
  const explicit =
    request.headers.get("x-jig-viewer")?.trim().toLowerCase() ?? "";
  if (ts !== "" && explicit !== "") return ts === explicit ? ts : "";
  if (ts !== "") return ts;
  if (explicit !== "") return explicit;
  return null;
}

/** The answer to one query over the log: `GET /rows`. A database a newer plugin wrote is a failure, as any other read's is. */
export function dashboardData(
  params: URLSearchParams,
  nowMs: number,
  root = stateRoot(),
): Outcome<RowsAnswer, "log-unreadable"> {
  return attempt("log-unreadable", "the outcome log cannot be read", () =>
    queryLog(params, nowMs, root, shownTimeZone(root)),
  );
}

function sameToken(given: string | null, token: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** One built page, as the server sends it: the body, compressed once, and its policy. */
interface Page {
  body: string;
  gzip: Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
}

/**
 * The policy a built page runs under. Decision text on the page comes from pull
 * requests, and the page's address and its storage hold tokens: only the
 * page's own script runs, and it can reach this server and GitHub's API, where
 * a card's Send posts a person's answer with the GitHub token they pasted into
 * that browser (`design/dispatch-dashboard.md` § When the dashboard writes).
 * A page that runs no script reaches this server alone.
 */
function contentPolicy(html: string): string {
  const script = /<script>([\s\S]*)<\/script>/i.exec(html)?.[1];
  const scripts =
    script === undefined
      ? "'none'"
      : `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
  return [
    "default-src 'none'",
    `script-src ${scripts}`,
    // The primitives position their popups with inline styles.
    "style-src 'unsafe-inline'",
    script === undefined
      ? "connect-src 'self'"
      : `connect-src 'self' ${GITHUB_API}`,
    ...(script === undefined ? [] : ["worker-src 'self'"]),
    "manifest-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function readPage(name: string): Page {
  const body = readFileSync(join(PAGE_DIR, name), "utf8");
  return {
    body,
    gzip: Bun.gzipSync(body),
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": contentPolicy(body),
    },
  };
}

/** Whether the request's `Accept-Encoding` allows gzip: named with a quality above zero, or allowed by `*` when it is not named. */
function acceptsGzip(request: Request): boolean {
  const header = request.headers.get("accept-encoding");
  if (header === null) return false;
  let gzip: number | undefined;
  let any: number | undefined;
  for (const part of header.split(",")) {
    const [name = "", ...params] = part.split(";").map((p) => p.trim());
    const q = params
      .map((p) => /^q=([0-9.]+)$/i.exec(p)?.[1])
      .find((v) => v !== undefined);
    const quality = q === undefined ? 1 : Number(q);
    const coding = name.toLowerCase();
    if (coding === "gzip") gzip = quality;
    else if (coding === "*") any = quality;
  }
  return (gzip ?? any ?? 0) > 0;
}

function pageResponse(page: Page, request: Request, status = 200): Response {
  return acceptsGzip(request)
    ? new Response(page.gzip, {
        status,
        headers: { ...page.headers, "content-encoding": "gzip" },
      })
    : new Response(page.body, { status, headers: page.headers });
}

/** The installable app's files, read once at start, by the path each is served at. */
function readAppFiles(): Map<
  string,
  { body: Uint8Array<ArrayBuffer>; headers: Record<string, string> }
> {
  return new Map(
    Object.entries(APP_FILES).map(
      ([path, { file, type, cacheControl, extraHeaders }]) => [
        path,
        {
          body: new Uint8Array(readFileSync(join(PAGE_DIR, file))),
          headers: {
            "content-type": type,
            "cache-control": cacheControl,
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
            ...extraHeaders,
          },
        },
      ],
    ),
  );
}

function jsonResponse(
  text: string,
  request: Request,
  status: number,
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
  return Buffer.byteLength(text, "utf8") >= COMPRESS_FROM_BYTES &&
    acceptsGzip(request)
    ? new Response(Bun.gzipSync(text), {
        status,
        headers: { ...headers, "content-encoding": "gzip" },
      })
    : new Response(text, { status, headers });
}

function answered<T>(
  outcome: Answer<T> | Outcome<T>,
  request: Request,
  status: number,
): Response {
  // A failure's cause is for the log: the page gets its code and reason.
  const wire: Answer<T> = outcome.ok
    ? outcome
    : {
        ok: false,
        failure: { code: outcome.failure.code, reason: outcome.failure.reason },
      };
  return jsonResponse(JSON.stringify(wire), request, status);
}

/** The HTTP status of a refused read, by its code; any other failure is a 503. */
const REFUSAL_STATUS: ReadonlyMap<string, number> = new Map([
  ["viewer-required", 401],
  ["viewer-refused", 403],
  ["viewer-ambiguous", 403],
  ["receipt-refused", 403],
  ["repository-refused", 403],
  ["scoreboard-refused", 403],
]);

/** A read's answer: 200 with its value, 401/403 on viewer refusal, or 503 with its code and reason, which the server logs with what was thrown. */
function readAnswer<T>(outcome: Outcome<T>, request: Request): Response {
  if (outcome.ok) return answered(outcome, request, 200);
  const code = outcome.failure.code;
  const status = REFUSAL_STATUS.get(code) ?? 503;
  if (status === 503) {
    console.error(
      `jig dispatch dashboard: ${code}: ${outcome.failure.reason}`,
      outcome.failure.cause ?? "",
    );
  }
  return answered(outcome, request, status);
}

/** `GET /receipt`: the newest tick's receipt, or, for a page naming the run it shows, a refusal when a newer tick took its place. */
async function receiptAnswer(
  url: URL,
  request: Request,
  source: DashboardSource,
  viewer: string | null,
): Promise<Response> {
  const run = url.searchParams.get("run");
  const host = url.searchParams.get("host");
  const stored = await source.receipt(run, host, viewer);
  if (!stored.ok) return readAnswer(stored, request);
  if (
    run !== null &&
    stored.value !== null &&
    stored.value.runId !== run &&
    !run.endsWith(`:${stored.value.runId}`)
  )
    return answered(
      failed(
        "receipt-superseded",
        `tick ${run} is no longer the newest; reload the page to read the newer receipt`,
      ),
      request,
      409,
    );
  return stored.value === null
    ? answered(
        failed("no-receipt", "no tick has written a receipt here yet"),
        request,
        404,
      )
    : jsonResponse(stored.value.receipt, request, 200);
}

export interface Dashboard {
  url: string;
  stop(): void;
}

/** The database file the dashboard reads in place, when it serves a snapshot; such a dashboard takes no acts and reads no other source. */
function snapshotPath(
  options: {
    snapshot?: boolean;
    acts?: unknown;
    hub?: unknown;
    source?: unknown;
  },
  root: string,
): string | null {
  if (options.snapshot !== true) return null;
  if (options.acts !== undefined)
    throw new ExitError(
      USAGE_EXIT,
      "a dashboard that reads a snapshot of the state database takes no acts",
    );
  if (options.hub !== undefined || options.source !== undefined)
    throw new ExitError(
      USAGE_EXIT,
      "a dashboard reads a snapshot of the state database in place, or a hub or a supplied source, not both",
    );
  return statePath(root);
}

/** Read `path` in place until the returned call, when the dashboard serves a snapshot; nothing to undo otherwise. */
function readSnapshotInPlace(path: string | null): () => void {
  if (path !== null) return readInPlace(path);
  return () => undefined;
}

function wrapSourceWithGrants(
  inner: DashboardSource,
  grants: readonly ViewerScope[],
): DashboardSource {
  const check = (viewer: string | null): Outcome<ViewerScope, string> => {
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
    return scope === null
      ? failed(
          "viewer-refused",
          `viewer ${viewer} is not granted access to this dashboard`,
        )
      : { ok: true, value: scope };
  };
  const innerWaitForChange = inner.waitForChange;
  return {
    async state(nowMs, viewer) {
      const scope = check(viewer);
      if (!scope.ok) return scope;
      const res = await inner.state(nowMs, viewer);
      if (!res.ok) return res;
      return {
        ok: true,
        value: filterStateAnswerForViewer(res.value, scope.value),
      };
    },
    ...(innerWaitForChange === undefined
      ? {}
      : {
          async waitForChange(since, waitMs, viewer, signal) {
            const scope = check(viewer);
            if (!scope.ok) return scope;
            if (scope.value.repositories !== "all")
              return failed(
                "viewer-refused",
                "change waits from a supplied source cannot be scoped to a partial grant",
              );
            return innerWaitForChange(since, waitMs, viewer, signal);
          },
        }),
    async rows(params, nowMs, viewer) {
      const scope = check(viewer);
      if (!scope.ok) return scope;
      if (scope.value.repositories !== "all")
        return failed(
          "viewer-refused",
          "row answers from a supplied source cannot be scoped to a partial grant after limiting",
        );
      const res = await inner.rows(params, nowMs, viewer);
      if (!res.ok) return res;
      if (viewerSeesFleetResources(scope.value)) return res;
      return {
        ok: true,
        value: {
          ...res.value,
          rows: res.value.rows.map(publicLogRow),
          options: { ...res.value.options, account: [] },
        },
      };
    },
    async scoreboard(params, nowMs, viewer) {
      const scope = check(viewer);
      if (!scope.ok) return scope;
      if (!viewerSeesFleetResources(scope.value))
        return failed(
          "viewer-refused",
          "scoreboards from a supplied source require fleet visibility",
        );
      return inner.scoreboard(params, nowMs, viewer);
    },
    async health(params, nowMs, viewer) {
      const scope = check(viewer);
      if (!scope.ok) return scope;
      if (scope.value.repositories !== "all")
        return failed(
          "viewer-refused",
          "health answers from a supplied source cannot be scoped to a partial grant after limiting",
        );
      const res = await inner.health(params, nowMs, viewer);
      if (!res.ok) return res;
      return {
        ok: true,
        value: filterLineHealthForViewer(res.value, scope.value),
      };
    },
    async receipt(run, host, viewer) {
      const scope = check(viewer);
      if (!scope.ok) return scope;
      if (!viewerSeesFleetResources(scope.value))
        return failed(
          "viewer-refused",
          "receipts require owner/fleet visibility over every repository",
        );
      return inner.receipt(run, host, viewer);
    },
    async readPr(repo, pr, viewer) {
      const scope = check(viewer);
      if (!scope.ok) return null;
      if (!viewerAllowsRepo(scope.value, repo)) return null;
      return inner.readPr(repo, pr, viewer);
    },
  };
}

function resolveDashboardSource(
  root: string,
  source: DashboardSource | undefined,
  hub: DashboardHub | undefined,
  readPr: ReturnType<typeof prReader> | undefined,
  liveWorkers: boolean,
  viewerGrants?: readonly ViewerScope[],
): DashboardSource {
  if (source !== undefined)
    return viewerGrants === undefined
      ? source
      : wrapSourceWithGrants(source, viewerGrants);
  if (hub !== undefined)
    return viewerGrants === undefined
      ? hubDashboardSource(hub)
      : wrapSourceWithGrants(hubDashboardSource(hub), viewerGrants);
  return localDashboardSource(root, readPr, liveWorkers, viewerGrants);
}

/** The capacity answer a hub, snapshot or supplied source dashboard gives: no host telemetry. */
function capacityUnavailable(): Outcome<never, string> {
  return failed(
    "capacity-unavailable",
    "capacity is available on the dispatcher host's live dashboard",
  );
}

/**
 * The capacity reader a dashboard answers with. Only a dashboard that reads
 * its own source answers host telemetry: a hub, snapshot or supplied source
 * dashboard answers none, whatever reader a caller supplies, because a supplied
 * reader is not viewer-scoped and would answer every viewer over that source's
 * per-viewer grants or the snapshot's isolation.
 */
function capacityReaderFor(options: {
  snapshot: boolean;
  hub: DashboardHub | undefined;
  source: DashboardSource | undefined;
  readCapacity: CapacityReader | undefined;
  root: string;
  signal: AbortSignal;
}): CapacityReader {
  if (
    options.snapshot ||
    options.hub !== undefined ||
    options.source !== undefined
  )
    return capacityUnavailable;
  if (options.readCapacity !== undefined) return options.readCapacity;
  return localCapacityReader(options.root, options.signal);
}

function checkDashboardTokenPolicy(
  token: string | null,
  listen: Listen,
  hub: DashboardHub | undefined,
): void {
  if (token !== null) return;
  if (!isLoopback(listen))
    throw new ExitError(
      USAGE_EXIT,
      `the dashboard serves without a token only on a loopback address, not ${listen.host}`,
    );
  if (hub?.viewer !== undefined)
    throw new ExitError(
      USAGE_EXIT,
      "dashboard.hub.viewer requires token protection on the TCP address; serve per-viewer front requests over dashboard.socket",
    );
}

/** Serve the dashboard on `listen`, reading what the dispatcher recorded under `root`, until `stop`. */
export function serveDashboard(options: {
  listen: Listen;
  port?: number;
  root?: string;
  /** The token a request needs; `null` serves without one, which only a loopback address may. */
  token?: string | null;
  /** Host names a front forwards under, besides the loopback names; only read when no token is asked for. */
  allowedHosts?: readonly string[];
  /** The private Unix socket to listen on as well, mode 0600; an absolute path. */
  socket?: string;
  /** The clock the answers read; the real one unless a check holds it still. */
  now?: () => number;
  /** A forge reader; fixtures provide their own instead of reaching a live account. */
  readPr?: ReturnType<typeof prReader>;
  /**
   * Whether the local source reads the workers beside `root`; a fixture that
   * pins a recorded line stops the overlay, so it answers the line as a
   * snapshot with its own capacity.
   */
  liveWorkers?: boolean;
  /** The live-check report; until one is supplied `GET /checks` answers `checks-unavailable`. */
  readChecks?: ChecksReader;
  /** The local capacity report; fixtures supply one instead of reading host telemetry. */
  readCapacity?: CapacityReader;
  /** Who may act through the private socket (`dashboard.acts`) and the front's address; no act route when absent. */
  acts?: Omit<ActsOptions, "root" | "now">;
  /**
   * Read `root`'s database in place as a snapshot another process writes and
   * replaces whole (`readInPlace`): read-only, from read-only storage too,
   * with no copy kept. A dashboard that reads a snapshot takes no acts, and
   * reads no hub or supplied source.
   */
  snapshot?: boolean;
  /** Hub source configuration (`dashboard.hub`); when set, the dashboard reads every enrolled host through the hub's `/feed`. */
  hub?: DashboardHub;
  /** Server-side viewer grants enforced before serializing `StateAnswer`, `RowsAnswer`, or hub-sourced snapshots. */
  viewerGrants?: readonly ViewerScope[];
  /** Custom data source (overrides `hub` and local SQLite; primarily for tests); such a dashboard answers no capacity. */
  source?: DashboardSource;
}): Dashboard {
  const token =
    options.token === undefined
      ? crypto.randomUUID().replace(/-/g, "")
      : options.token;
  checkDashboardTokenPolicy(token, options.listen, options.hub);
  const fronts = (options.allowedHosts ?? []).map((name) => name.toLowerCase());
  const root = options.root ?? stateRoot();
  const snapshot = snapshotPath(options, root);
  const now = options.now ?? currentMs;
  const page = readPage("index.html");
  const refused = readPage("refused.html");
  const appFiles = readAppFiles();

  const source = resolveDashboardSource(
    root,
    options.source,
    options.hub,
    options.readPr,
    options.liveWorkers ?? snapshot === null,
    options.viewerGrants,
  );
  const capacitySignal = new AbortController();
  const readCapacity = capacityReaderFor({
    snapshot: snapshot !== null,
    hub: options.hub,
    source: options.source,
    readCapacity: options.readCapacity,
    root,
    signal: capacitySignal.signal,
  });
  const reads = readsOf(
    source,
    now,
    readCapacity,
    options.readChecks,
    options.viewerGrants,
  );
  const acts =
    options.acts !== undefined &&
    options.socket !== undefined &&
    options.hub === undefined &&
    snapshot === null
      ? actRoute({
          ...options.acts,
          root,
          now,
          ...(options.viewerGrants === undefined
            ? {}
            : { viewerGrants: options.viewerGrants }),
        })
      : null;

  async function changesAnswer(
    url: URL,
    request: Request,
    viewer: string | null,
  ): Promise<Response> {
    if (source.waitForChange === undefined)
      return answered(
        failed(
          "changes-unavailable",
          "change-driven refresh is available on hub-backed dashboards",
        ),
        request,
        404,
      );
    if (options.viewerGrants !== undefined) {
      if (viewer === null)
        return answered(
          failed(
            "viewer-required",
            "viewer identity is required for this dashboard",
          ),
          request,
          401,
        );
      if (viewer === "")
        return answered(
          failed(
            "viewer-ambiguous",
            "conflicting viewer identity headers were supplied",
          ),
          request,
          403,
        );
      if (findViewerScope(options.viewerGrants, viewer) === null)
        return answered(
          failed(
            "viewer-refused",
            `viewer ${viewer} is not granted access to this dashboard`,
          ),
          request,
          403,
        );
    }
    const since = url.searchParams.get("since") ?? "";
    if (since === "")
      return answered(
        failed("invalid-params", "changes requires a since cursor"),
        request,
        400,
      );
    const rawWait = Number(url.searchParams.get("waitMs") ?? "25000");
    const waitMs =
      Number.isFinite(rawWait) && rawWait >= 0
        ? Math.min(Math.floor(rawWait), 25_000)
        : 25_000;
    return readAnswer(
      await source.waitForChange(since, waitMs, viewer, request.signal),
      request,
    );
  }

  async function route(
    request: Request,
    url: URL,
    viewer: string | null,
  ): Promise<Response> {
    if (url.pathname === "/pr")
      return jsonResponse(
        JSON.stringify(
          await source.readPr(
            url.searchParams.get("repo") ?? "",
            url.searchParams.get("pr") ?? "",
            viewer,
          ),
        ),
        request,
        200,
      );
    if (url.pathname === "/") return pageResponse(page, request);
    const read = reads[url.pathname];
    if (read !== undefined) return readAnswer(await read(url, viewer), request);
    if (url.pathname === "/changes") return changesAnswer(url, request, viewer);
    if (url.pathname === "/receipt")
      return receiptAnswer(url, request, source, viewer);
    const appFile = appFiles.get(url.pathname);
    if (appFile !== undefined)
      return new Response(appFile.body, { headers: appFile.headers });
    return answered(
      failed("not-found", `this dashboard has no ${url.pathname}`),
      request,
      404,
    );
  }

  /** The refusal a request on the address earns before it is routed; `null` when it may go on. */
  function turnedAway(request: Request, url: URL): Response | null {
    // Without a token the request's own authority is the only check: a page
    // an attacker's name rebinds to this address must not read it.
    if (token === null)
      return authorityAllowed(request.headers.get("host"), fronts)
        ? null
        : answered(
            failed(
              "host-refused",
              "this dashboard answers only to its loopback names and the front hosts the machine file lists",
            ),
            request,
            403,
          );
    if (sameToken(url.searchParams.get("token"), token)) return null;
    return url.pathname === "/"
      ? pageResponse(refused, request, 403)
      : answered(
          failed(
            "token-refused",
            "this dashboard needs the token its command printed",
          ),
          request,
          403,
        );
  }

  /** Answer one request; `onSocket` is the private socket, whose mode is its own check. */
  async function answer(
    request: Request,
    onSocket: boolean,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (onSocket && acts !== null && ACT_PATHS.has(url.pathname))
      return withinBoundary(request, url, async () => {
        const act = await acts(request, url.pathname);
        return answered(act.body, request, act.status);
      });
    if (request.method !== "GET")
      return answered(
        failed("not-allowed", "this dashboard only reads"),
        request,
        405,
      );
    const turned = onSocket ? null : turnedAway(request, url);
    if (turned !== null) return turned;
    const viewer = onSocket
      ? socketViewer(request)
      : (options.hub?.viewer ?? null);
    return withinBoundary(request, url, () => route(request, url, viewer));
  }

  /** The defect boundary around answering one request. */
  async function withinBoundary(
    request: Request,
    url: URL,
    work: () => Promise<Response>,
  ): Promise<Response> {
    try {
      return await work();
    } catch (defect) {
      console.error(
        "jig dispatch dashboard: a defect while answering",
        url.pathname,
        defect,
      );
      return answered(
        failed(
          "defect",
          "the dashboard hit a bug answering this; the terminal it runs in has the details",
        ),
        request,
        500,
      );
    }
  }

  const server = Bun.serve({
    hostname: options.listen.host,
    port: options.port ?? options.listen.port ?? DEFAULT_PORT,
    fetch: (request) => answer(request, false),
    idleTimeout: 45,
  });
  // Bound after the address, so a second reader on this configuration fails
  // on the address before it can touch a live reader's socket.
  const socket =
    options.socket === undefined
      ? null
      : bindSocket(options.socket, (request) => answer(request, true), {
          idleTimeout: 45,
        });
  if (socket !== null && !socket.ok) {
    server.stop(true);
    throw new ExitError(USAGE_EXIT, socket.failure.reason, {
      cause: socket.failure.cause,
    });
  }
  // Set before any request is answered, and only once serving began.
  const inPlace = readSnapshotInPlace(snapshot);
  const host = options.listen.host.includes(":")
    ? `[${options.listen.host}]`
    : options.listen.host;
  return {
    url: `http://${host}:${server.port}/${token === null ? "" : `?token=${token}`}`,
    stop: () => {
      capacitySignal.abort();
      stopActChildren();
      server.stop(true);
      inPlace();
      if (socket?.ok) socket.value.stop();
    },
  };
}

/** `jig dispatch dashboard`: serve until the process is stopped. */
export async function dashboardMain(
  listen: Listen | null,
  port: number | undefined,
  machinePath: string,
  requireToken = true,
  allowedHosts: readonly string[] = [],
  socket: string | null = null,
  acts: ActSettings | null = null,
  hub: DashboardHub | null = null,
  viewerGrants: readonly ViewerScope[] | null = null,
): Promise<number> {
  if (listen === null)
    throw new ExitError(
      USAGE_EXIT,
      `jig dispatch dashboard needs dashboard.listen in ${machinePath}: an address in the private or loopback ranges the host already trusts (see CONFIGURATION.md § The machine's dispatch file)`,
    );
  // A database a newer plugin wrote is refused before the page is served.
  // A hub-sourced dashboard reads from the hub and needs no local dispatcher DB.
  if (hub === null) existingStateDb();
  const dashboard = serveDashboard({
    listen,
    ...(socket === null ? {} : { socket }),
    ...(acts === null ? {} : { acts }),
    ...(hub === null ? {} : { hub }),
    ...(viewerGrants === null ? {} : { viewerGrants }),
    ...(port === undefined ? {} : { port }),
    ...(requireToken ? {} : { token: null, allowedHosts }),
  });
  console.log(`jig dispatch dashboard: ${dashboard.url}`);
  if (socket !== null)
    console.log(`Also listening on the private socket ${socket} (mode 0600).`);
  if (socket !== null && acts !== null)
    console.log(
      `It takes acts on that socket from ${acts.logins.join(", ")}, through jig send.`,
    );
  console.log(
    "It reads what the dispatcher recorded when the page asks; Ctrl-C stops it.",
  );
  await new Promise<void>((settle) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.on(signal, () => settle());
  });
  dashboard.stop();
  return 0;
}
