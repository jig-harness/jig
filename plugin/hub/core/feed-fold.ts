/**
 * Portable fold library for the hub's source feed (`/feed`) and the
 * multi-host dispatch dashboard
 * ([design/control-plane.md § One view of every host](../../../design/control-plane.md#one-view-of-every-host),
 * [design/dispatch-dashboard.md § The source feed](../../../design/dispatch-dashboard.md#the-source-feed-from-a-host-to-a-dashboard)).
 *
 * A per-host-partition, per-repository projection (`HostRepoProjection`) is
 * a pure cache of the fold over `hub_reports`: recomputed for the
 * repositories a report changed and rebuilt whenever `FOLD_VERSION`
 * advances. It holds no state of its own, and it holds the newest rows of
 * each kind (`PROJECTION_ROW_LIMITS`), not the whole retained history.
 *
 * `foldHubSnapshot()` combines every visible host's projections and the
 * hub's health into one `LineSnapshot` with every fact stamped with its
 * reporting host (`host`, `hostName`), Needs you across hosts, and the hub's
 * health beside its hosts. Every reported text field stays plain untrusted
 * data.
 */
import type {
  HostCapacity,
  HubHealth,
  LineAnsweredHold,
  LineCarried,
  LineHost,
  LineNeed,
  LinePark,
  LineQueued,
  LineReady,
  LineRepo,
  LineSession,
  LineSettled,
  LineSnapshot,
  LineWork,
} from "../../dispatch/lib/dashboard-contract.ts";
import { withReadableEvidence } from "../../dispatch/lib/line-evidence-fields.ts";
import {
  aggregateHealthSummary,
  type HealthHostInput,
} from "../../dispatch/lib/dashboard-health.ts";
import { withNeedInboxMetadata } from "../../dispatch/lib/dashboard-inbox.ts";
import {
  filterLineSnapshotForViewer,
  summarizeLine,
  type ViewerScope,
  viewerAllowsRepo,
  viewerSeesFleetResources,
} from "../../dispatch/lib/dashboard-viewer-scope.ts";
import type { LogRow } from "../../dispatch/lib/log.ts";
import { dropped } from "../../shared/dropped.ts";
import { isRepoIconDataUrl } from "../../shared/repo-icon-url.ts";
import { attempt } from "../../shared/outcome.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { HealthReport } from "./health.ts";
import { asObject, LINE_PART_KIND } from "./host-wire.ts";

/**
 * Version of the projection fold library. Bump whenever `HostRepoProjection`
 * or its derivation changes so stored projections rebuild automatically
 * from `hub_reports`.
 */
export const FOLD_VERSION = 3;

/**
 * How many of the newest rows (by `revision`) a projection keeps for each
 * kind that is not part of the line. A projection holds the newest rows of
 * each kind, so its size and the cost of rebuilding it do not grow with the
 * days of report history the hub keeps. The line kinds (`line` and
 * `LINE_PART_KIND`) are not counted: assembling the line needs every part,
 * and staging already bounds them.
 */
export const PROJECTION_ROW_LIMITS = {
  "drive-ledger": 500,
  "pickup-progress": 500,
  launch: 200,
} as const;

/** Report kinds that feed a host-partition projection. */
export const PROJECTION_KINDS: ReadonlySet<string> = new Set([
  "line",
  LINE_PART_KIND,
  "drive-ledger",
  "pickup-progress",
  "launch",
]);

/** Visibility class carried on every source-feed record envelope. */
export type FeedVisibility = "public" | "fleet" | "machine";

/** One source-feed record envelope (`snapshot` and `changes`). */
export interface FeedRecordEnvelope {
  readonly host: string;
  readonly hostName: string;
  readonly incarnation: string;
  readonly repository: string;
  readonly kind: string;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
  readonly at: string;
  readonly visibility: FeedVisibility;
  readonly body: unknown;
}

/** One repository slice as reported by a host (`kind: "line"`). */
export interface ReportedRepoLine {
  readonly runId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  /** The host's Jig release; `null` when it names none, and for a viewer who may not see the whole fleet. */
  readonly plugin: string | null;
  /** How the host's whole tick ended; `null` when it does not say, and for a viewer who may not see the whole fleet. */
  readonly exitStatus: number | null;
  readonly repo: LineRepo;
  readonly sessions: readonly LineSession[];
  readonly needs: readonly LineNeed[];
  readonly queue: readonly LineQueued[];
  readonly ready: readonly LineReady[];
  readonly carried: readonly LineCarried[];
  readonly parks: readonly LinePark[];
  readonly settled: readonly LineSettled[];
  readonly answeredHolds: readonly LineAnsweredHold[];
  /** Absent from the report of a host that does not keep work evidence. */
  readonly work?: readonly LineWork[];
  /** The whole host's slots, as its tick counted them; absent from the report of a host that does not send them. */
  readonly capacity?: HostCapacity;
}

export interface ProjectedLedger {
  readonly pr: number;
  readonly generation: number;
  readonly revision: number;
  readonly reportedAt: number;
  readonly body: Record<string, unknown>;
}

export interface ProjectedPickup {
  readonly id: string;
  readonly item: string;
  readonly claimedAt: string | null;
  readonly endedAt: string | null;
  readonly result: string | null;
  readonly openedAt: string | null;
  readonly revision: number;
  readonly reportedAt: number;
}

interface ProjectedMeta {
  readonly revision: number;
  readonly reportedAt: number;
}

export interface ProjectedLaunch extends ProjectedMeta {
  readonly id: string;
  readonly action: string;
  readonly createdAt: string;
  readonly account: string | null;
  readonly pr: number | null;
  readonly item: string | null;
  readonly claimedAt: string | null;
  readonly openedAt: string | null;
  readonly endedAt: string | null;
  readonly result: string | null;
  readonly resultAt: string | null;
}

/**
 * Cached projection for one `(host, repository)` pair in a host partition.
 * Rebuilt from `hub_reports` on report writes and whenever `FOLD_VERSION`
 * advances.
 */
export interface HostRepoProjection {
  readonly host: string;
  readonly incarnation: string;
  readonly repository: string;
  readonly foldVersion: number;
  readonly revision: number;
  readonly reportedAt: number;
  readonly line: ReportedRepoLine | null;
  readonly ledgers: readonly ProjectedLedger[];
  readonly pickups: readonly ProjectedPickup[];
  readonly launches: readonly ProjectedLaunch[];
}

/** One raw `hub_reports` row handed to the fold. */
export interface RawReportRow {
  readonly kind: string;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
  readonly reportedAt: number;
  readonly body: string | null;
}

/** One enrolled host as `/feed` describes it. */
export interface FeedHostInfo {
  readonly host: string;
  readonly name: string;
  readonly incarnation: string | null;
  readonly version: string | null;
  readonly repositories: readonly string[];
  readonly lastReportAt: number | null;
  readonly health: "green" | "stale";
  /** Current slot capacity, when the host reported one. */
  readonly capacity?: HostCapacity | null;
  /** Machine load resources, when the host reported them. */
  readonly resources?:
    | import("../../dispatch/lib/dashboard-relay-contract.ts").HostHealthResources
    | null;
}

/** One chronological entry returned by `/feed` `thread.get`. */
export interface FeedThreadEntry {
  readonly at: string;
  readonly kind: "comment" | "launch" | "pickup" | "outcome" | "ledger";
  readonly host: string;
  readonly hostName: string;
  readonly author: string | null;
  readonly summary: string;
  readonly body: string | null;
  readonly url: string | null;
  readonly key: string;
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  const parsed = attempt(
    "invalid-json",
    "unreadable report body",
    (): unknown => JSON.parse(text),
  );
  if (!parsed.ok) {
    dropped(
      parsed.failure.cause ?? parsed.failure,
      "unreadable report body skipped while folding feed records",
    );
    return null;
  }
  return asObject(parsed.value);
}

function arrayOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A host's reported slots; `null` when it reported none that read. */
function capacityOf(value: unknown): HostCapacity | null {
  const capacity = asObject(value);
  return capacity === null
    ? null
    : {
        busy: numberOrNull(capacity.busy),
        slots: numberOrNull(capacity.slots),
      };
}

/** Extracts a typed `ReportedRepoLine` from an assembled line report object. */
export function normalizeReportedLine(
  reported: Record<string, unknown> | null,
): ReportedRepoLine | null {
  if (reported === null) return null;
  const raw = withReadableEvidence(reported);
  const repo = asObject(raw.repo);
  if (
    repo === null ||
    typeof raw.runId !== "string" ||
    typeof raw.startedAt !== "string" ||
    typeof raw.finishedAt !== "string"
  )
    return null;
  const sanitizedRepo =
    repo.icon === undefined || isRepoIconDataUrl(repo.icon)
      ? repo
      : Object.fromEntries(Object.entries(repo).filter(([k]) => k !== "icon"));
  const capacity = capacityOf(raw.capacity);
  return {
    runId: raw.runId,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt,
    plugin: stringOrNull(raw.plugin),
    exitStatus: numberOrNull(raw.exitStatus),
    repo: sanitizedRepo as unknown as LineRepo,
    sessions: arrayOf<LineSession>(raw.sessions),
    needs: arrayOf<LineNeed>(raw.needs),
    queue: arrayOf<LineQueued>(raw.queue),
    ready: arrayOf<LineReady>(raw.ready),
    carried: arrayOf<LineCarried>(raw.carried),
    parks: arrayOf<LinePark>(raw.parks),
    settled: arrayOf<LineSettled>(raw.settled),
    answeredHolds: arrayOf<LineAnsweredHold>(raw.answeredHolds),
    ...(raw.work === undefined ? {} : { work: arrayOf<LineWork>(raw.work) }),
    ...(capacity === null ? {} : { capacity }),
  };
}

function extractLedger(
  row: RawReportRow,
  obj: Record<string, unknown>,
): ProjectedLedger | null {
  const pr = Number(row.key);
  if (!Number.isSafeInteger(pr) || pr <= 0) return null;
  return {
    pr,
    generation: row.generation,
    revision: row.revision,
    reportedAt: row.reportedAt,
    body: obj,
  };
}

function extractPickup(
  row: RawReportRow,
  obj: Record<string, unknown>,
): ProjectedPickup | null {
  const id = stringOrNull(obj.id);
  const item = stringOrNull(obj.item);
  if (id === null || item === null) return null;
  return {
    id,
    item,
    claimedAt: stringOrNull(obj.claimedAt),
    endedAt: stringOrNull(obj.endedAt),
    result: stringOrNull(obj.result),
    openedAt: stringOrNull(obj.openedAt),
    revision: row.revision,
    reportedAt: row.reportedAt,
  };
}

function extractLaunch(
  row: RawReportRow,
  obj: Record<string, unknown>,
): ProjectedLaunch | null {
  const id = stringOrNull(obj.id);
  const action = stringOrNull(obj.action);
  const createdAt = stringOrNull(obj.createdAt);
  if (id === null || action === null || createdAt === null) return null;
  return {
    id,
    action,
    pr: numberOrNull(obj.pr),
    item: stringOrNull(obj.item),
    createdAt,
    claimedAt: stringOrNull(obj.claimedAt),
    endedAt: stringOrNull(obj.endedAt),
    result: stringOrNull(obj.result),
    resultAt: stringOrNull(obj.resultAt),
    account: stringOrNull(obj.account),
    openedAt: stringOrNull(obj.openedAt),
    revision: row.revision,
    reportedAt: row.reportedAt,
  };
}

function addProjectionRow(
  row: RawReportRow,
  ledgers: ProjectedLedger[],
  pickups: ProjectedPickup[],
  launches: ProjectedLaunch[],
): void {
  const obj = parseJsonObject(row.body);
  if (obj === null) return;
  if (row.kind === "drive-ledger") {
    const ledger = extractLedger(row, obj);
    if (ledger !== null) ledgers.push(ledger);
    return;
  }
  if (row.kind === "pickup-progress") {
    const pickup = extractPickup(row, obj);
    if (pickup !== null) pickups.push(pickup);
    return;
  }
  if (row.kind === "launch") {
    const launch = extractLaunch(row, obj);
    if (launch !== null) launches.push(launch);
  }
}

/**
 * Pure per-partition fold: turns one `(host, repository)`'s assembled line
 * and non-line report rows into a `HostRepoProjection`.
 */
export function foldHostRepoRecords(input: {
  readonly host: string;
  readonly incarnation: string;
  readonly repository: string;
  readonly line: Record<string, unknown> | null;
  readonly lineRevision: number;
  readonly lineReportedAt: number;
  readonly rows: readonly RawReportRow[];
}): HostRepoProjection {
  let maxRevision = input.lineRevision;
  let maxReportedAt = input.lineReportedAt;
  const ledgers: ProjectedLedger[] = [];
  const pickups: ProjectedPickup[] = [];
  const launches: ProjectedLaunch[] = [];

  for (const row of input.rows) {
    if (row.revision > maxRevision) maxRevision = row.revision;
    if (row.reportedAt > maxReportedAt) maxReportedAt = row.reportedAt;
    addProjectionRow(row, ledgers, pickups, launches);
  }

  ledgers.sort((a, b) => a.pr - b.pr);
  pickups.sort(
    (a, b) => a.item.localeCompare(b.item) || a.id.localeCompare(b.id),
  );
  launches.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
  );

  return {
    host: input.host,
    incarnation: input.incarnation,
    repository: input.repository,
    foldVersion: FOLD_VERSION,
    revision: maxRevision,
    reportedAt: maxReportedAt,
    line: normalizeReportedLine(input.line),
    ledgers,
    pickups,
    launches,
  };
}

/** Converts a hub `HealthReport` to the dashboard's `HubHealth` view shape. */
function toHubHealth(report: HealthReport): HubHealth {
  return {
    at: isoFromMs(report.at),
    class: report.class,
    jobs: report.jobs.map((j) => ({
      job: j.id,
      class: j.class,
      lastRunAt:
        typeof j.lastResultAt === "number" && Number.isFinite(j.lastResultAt)
          ? isoFromMs(j.lastResultAt)
          : null,
      consecutiveFailures: j.consecutiveFailures,
    })),
    feeds: report.feeds.map((f) => ({
      feed: f.feed,
      ageMs: f.ageMs,
      class: f.class,
    })),
    thresholds: report.thresholds.map((t) => ({
      signal: t.signal,
      class: t.class,
      value: t.value,
      detail: `${t.unit} (${t.direction} ${t.degraded}/${t.red})`,
    })),
    sinks: report.sinks.map((s) => ({
      sink: s.sink,
      set: s.set,
      class: s.class,
      lastCode: s.lastCode,
    })),
    changes: {
      held: { ...report.changes.held },
      wakeups: report.changes.wakeups,
      cursorsExpired: report.changes.cursorsExpired,
    },
    ...(report.withheld === undefined ? {} : { withheld: report.withheld }),
  };
}

/** Converts `HostRepoProjection` items to `FeedRecordEnvelope[]` for `snapshot`. */
export function envelopesFromProjection(
  hostName: string,
  projection: HostRepoProjection,
  visibility: FeedVisibility = "public",
): FeedRecordEnvelope[] {
  const envelopes: FeedRecordEnvelope[] = [];
  const at = isoFromMs(projection.reportedAt);
  if (projection.line !== null) {
    envelopes.push({
      host: projection.host,
      hostName,
      incarnation: projection.incarnation,
      repository: projection.repository,
      kind: "line",
      key: "latest",
      generation: 0,
      revision: projection.revision,
      at,
      visibility,
      body: projection.line,
    });
  }
  for (const ledger of projection.ledgers) {
    envelopes.push({
      host: projection.host,
      hostName,
      incarnation: projection.incarnation,
      repository: projection.repository,
      kind: "drive-ledger",
      key: String(ledger.pr),
      generation: ledger.generation,
      revision: ledger.revision,
      at: isoFromMs(ledger.reportedAt),
      visibility,
      body: ledger.body,
    });
  }
  for (const pickup of projection.pickups) {
    envelopes.push({
      host: projection.host,
      hostName,
      incarnation: projection.incarnation,
      repository: projection.repository,
      kind: "pickup-progress",
      key: JSON.stringify([pickup.id, pickup.item]),
      generation: 0,
      revision: pickup.revision,
      at: isoFromMs(pickup.reportedAt),
      visibility,
      body: pickup,
    });
  }
  return envelopes;
}

interface SnapshotAccum {
  readonly sessions: LineSession[];
  readonly needs: LineNeed[];
  readonly queue: LineQueued[];
  readonly ready: LineReady[];
  readonly carried: LineCarried[];
  readonly parks: LinePark[];
  readonly settled: LineSettled[];
  readonly answeredHolds: LineAnsweredHold[];
  readonly repos: LineRepo[];
  readonly work: LineWork[];
  /** The hosts with a line in view, each with whether every one of its lines carried work evidence. */
  readonly keepsWork: Map<string, boolean>;
  /** Each host's slots, from the newest of its repositories' lines. */
  readonly capacity: Map<string, { finishedMs: number; slots?: HostCapacity }>;
  newestRunId: string;
  newestStartedAtMs: number;
  newestFinishedAtMs: number;
  newestPlugin: string | null;
  /** The first failure among the hosts' ticks, else `0`; `null` while none says how it ended. */
  exitStatus: number | null;
}

function pushStamped<T extends { host?: string; hostName?: string }>(
  target: T[],
  items: readonly T[],
  stamp: { readonly host: string; readonly hostName: string },
): void {
  for (const item of items) target.push({ ...item, ...stamp });
}

/** Adds the facts only some releases report: a line's work, and its host's slots from the newest line that has them. */
function appendEvidence(
  accum: SnapshotAccum,
  line: ReportedRepoLine,
  stamp: { readonly host: string; readonly hostName: string },
  finishedMs: number,
): void {
  const { host } = stamp;
  pushStamped(accum.work, line.work ?? [], stamp);
  accum.keepsWork.set(
    host,
    line.work !== undefined && accum.keepsWork.get(host) !== false,
  );
  const counted = accum.capacity.get(host);
  if (line.capacity !== undefined) {
    if (counted === undefined || finishedMs >= counted.finishedMs)
      accum.capacity.set(host, { finishedMs, slots: line.capacity });
  } else if (counted === undefined || finishedMs > counted.finishedMs) {
    // The newest line reports no slots: an older line's numbers are not current.
    accum.capacity.set(host, { finishedMs });
  }
}

function appendProjectionLine(
  accum: SnapshotAccum,
  proj: HostRepoProjection,
  hostName: string,
): void {
  const line = proj.line;
  if (line === null) return;
  const stamp = { host: proj.host, hostName };

  const rawStarted = parseMs(line.startedAt);
  const rawFinished = parseMs(line.finishedAt);
  const startedMs = Number.isFinite(rawStarted) ? rawStarted : 0;
  const finishedMs = Number.isFinite(rawFinished) ? rawFinished : 0;
  if (finishedMs >= accum.newestFinishedAtMs) {
    accum.newestFinishedAtMs = finishedMs;
    accum.newestStartedAtMs = startedMs || finishedMs;
    accum.newestRunId = `${proj.host}:${line.runId}`;
    accum.newestPlugin = line.plugin ?? accum.newestPlugin;
  }
  if (line.exitStatus !== null && !accum.exitStatus)
    accum.exitStatus = line.exitStatus;

  accum.repos.push({ ...line.repo, ...stamp });
  pushStamped(accum.sessions, line.sessions, stamp);
  for (const need of line.needs) {
    accum.needs.push(withNeedInboxMetadata({ ...need, ...stamp }));
  }
  pushStamped(accum.queue, line.queue, stamp);
  pushStamped(accum.ready, line.ready, stamp);
  pushStamped(accum.carried, line.carried, stamp);
  accum.parks.push(...line.parks);
  pushStamped(accum.settled, line.settled, stamp);
  appendEvidence(accum, line, stamp, finishedMs);
  for (const ah of line.answeredHolds) {
    accum.answeredHolds.push({
      ...ah,
      ...(ah.need ? { need: { ...ah.need, ...stamp } } : {}),
      ...stamp,
    });
  }
}

/** Why a host's work is missing from `LineSnapshot.work` or not whole; nothing for a host whose every line carries it. */
function workGap(keepsWork: boolean | undefined): Pick<LineHost, "gaps"> {
  if (keepsWork === true) return {};
  const reason =
    keepsWork === undefined
      ? "this host has reported no line yet"
      : "this host's Jig release does not report its work's evidence";
  return { gaps: [{ field: "work", reason }] };
}

function lineHostsOf(hosts: readonly FeedHostInfo[]): LineHost[] {
  return hosts.map((h) => ({
    host: h.host,
    name: h.name,
    incarnation: h.incarnation,
    version: h.version,
    repositories: [...h.repositories],
    lastReportAt: h.lastReportAt === null ? null : isoFromMs(h.lastReportAt),
    health: h.health,
    ...(h.capacity == null ? {} : { capacity: h.capacity }),
    ...(h.resources == null ? {} : { resources: h.resources }),
  }));
}

/** One host as main's health aggregation reads it, with its slots and occupancy. */
function healthHostOf(h: LineHost): HealthHostInput {
  const capacity = h.capacity;
  return {
    host: h.host,
    name: h.name,
    health: h.health,
    lastReportAt: h.lastReportAt,
    repositories: h.repositories,
    capacity:
      capacity == null
        ? null
        : {
            busySlots: capacity.busy,
            totalSlots: capacity.slots,
            occupancy:
              capacity.busy !== null &&
              capacity.slots !== null &&
              capacity.slots > 0
                ? capacity.busy / capacity.slots
                : null,
          },
    resources: h.resources ?? null,
  };
}

function outcomesFor(
  outcomes: readonly LogRow[] | undefined,
  viewerScope: ViewerScope | undefined,
): readonly LogRow[] | undefined {
  return viewerScope === undefined || outcomes === undefined
    ? outcomes
    : outcomes.filter((row) => viewerAllowsRepo(viewerScope, row.repo));
}

function healthSummaryOf(
  input: {
    readonly nowMs: number;
    readonly viewerScope?: ViewerScope;
    readonly outcomes?: readonly LogRow[];
  },
  lineHosts: readonly LineHost[],
) {
  const outcomes = outcomesFor(input.outcomes, input.viewerScope);
  return aggregateHealthSummary({
    nowMs: input.nowMs,
    fleetResourcesVisible:
      input.viewerScope === undefined
        ? true
        : viewerSeesFleetResources(input.viewerScope),
    hosts: lineHosts.map(healthHostOf),
    ...(outcomes === undefined ? {} : { outcomes }),
  });
}

function snapshotHosts(
  lineHosts: readonly LineHost[],
  accum: SnapshotAccum,
): LineHost[] {
  return lineHosts.map((host) => {
    const capacity = accum.capacity.get(host.host)?.slots;
    return {
      ...host,
      ...workGap(accum.keepsWork.get(host.host)),
      ...(capacity === undefined ? {} : { capacity }),
    };
  });
}

function scopeSnapshot(
  assembled: LineSnapshot,
  viewerScope: ViewerScope | undefined,
): LineSnapshot {
  return viewerScope === undefined
    ? { ...assembled, summary: summarizeLine(assembled) }
    : {
        ...filterLineSnapshotForViewer(assembled, viewerScope, {
          healthScoped: true,
        }),
      };
}

/**
 * Folds every visible host's `HostRepoProjection`s and the hub's health into
 * one unified `LineSnapshot` for the dashboard page. Every fact is stamped
 * with its reporting host (`host`, `hostName`), Needs you merges across
 * hosts, and the hub's health sits beside its enrolled hosts.
 */
export function foldHubSnapshot(input: {
  readonly hosts: readonly FeedHostInfo[];
  readonly projections: readonly HostRepoProjection[];
  readonly health: HealthReport | null;
  readonly nowMs: number;
  readonly timeZone?: string;
  readonly viewerScope?: ViewerScope;
  readonly outcomes?: readonly LogRow[];
}): LineSnapshot | null {
  const hostNames = new Map(input.hosts.map((h) => [h.host, h.name]));
  const lineHosts = lineHostsOf(input.hosts);

  const hubHealth =
    input.health === null ? undefined : toHubHealth(input.health);

  if (
    input.projections.length === 0 &&
    lineHosts.length === 0 &&
    hubHealth === undefined
  )
    return null;

  const accum: SnapshotAccum = {
    sessions: [],
    needs: [],
    queue: [],
    ready: [],
    carried: [],
    parks: [],
    settled: [],
    answeredHolds: [],
    repos: [],
    work: [],
    keepsWork: new Map(),
    capacity: new Map(),
    newestRunId: "hub",
    newestStartedAtMs: 0,
    newestFinishedAtMs: 0,
    newestPlugin: null,
    exitStatus: null,
  };

  const sorted = [...input.projections].sort(
    (a, b) =>
      a.host.localeCompare(b.host) || a.repository.localeCompare(b.repository),
  );
  for (const proj of sorted)
    appendProjectionLine(accum, proj, hostNames.get(proj.host) ?? proj.host);

  // Sort needs oldest first, then repo, target, host for deterministic multi-host display.
  accum.needs.sort(
    (a, b) =>
      a.since.localeCompare(b.since) ||
      a.repo.localeCompare(b.repo) ||
      a.target.localeCompare(b.target) ||
      (a.host ?? "").localeCompare(b.host ?? ""),
  );
  accum.settled.sort((a, b) => b.at.localeCompare(a.at));

  const fallbackIso = isoFromMs(input.nowMs);
  const newestWorldMs = accum.repos.reduce(
    (m, r) => Math.max(m, parseMs(r.worldObservedAt ?? "") || 0),
    0,
  );
  const assembled: LineSnapshot = {
    version: 1,
    runId: accum.newestRunId,
    startedAt:
      accum.newestStartedAtMs > 0
        ? isoFromMs(accum.newestStartedAtMs)
        : fallbackIso,
    finishedAt:
      accum.newestFinishedAtMs > 0
        ? isoFromMs(accum.newestFinishedAtMs)
        : fallbackIso,
    exitStatus: accum.exitStatus,
    apply: true,
    applyWithheld: null,
    intervalMs: 120_000,
    longestTickMs: 0,
    plugin: accum.newestPlugin,
    ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
    accounts: [],
    lastAccount: null,
    sessions: accum.sessions,
    needs: accum.needs,
    answeredHolds: accum.answeredHolds,
    settled: accum.settled,
    carried: accum.carried,
    queue: accum.queue,
    ready: accum.ready,
    repos: accum.repos,
    parks: accum.parks,
    // With no host that reports work, the list is not known rather than empty.
    ...([...accum.keepsWork.values()].includes(true) || accum.work.length > 0
      ? { work: accum.work }
      : {}),
    hosts: snapshotHosts(lineHosts, accum),
    ...(hubHealth === undefined ? {} : { hubHealth }),
    ...(newestWorldMs > 0 ? { worldObservedAt: isoFromMs(newestWorldMs) } : {}),
    health: healthSummaryOf(input, lineHosts),
  };
  return scopeSnapshot(assembled, input.viewerScope);
}

/** One raw row with its reporting host, used by `foldThreadEntries`. */
export interface StampedThreadRow extends RawReportRow {
  readonly host: string;
  readonly hostName: string;
}

interface ThreadFilter {
  readonly pr?: number | null;
  readonly item?: string | null;
}

function correspondenceEntry(
  row: StampedThreadRow,
  obj: Record<string, unknown>,
  filter: ThreadFilter,
  atDefault: string,
): FeedThreadEntry | null {
  if (filter.pr == null || obj.pr !== filter.pr) return null;
  const author = stringOrNull(obj.author);
  return {
    at: stringOrNull(obj.createdAt) ?? atDefault,
    kind: "comment",
    host: row.host,
    hostName: row.hostName,
    author,
    summary: `comment by ${author ?? "unknown"}`,
    body: stringOrNull(obj.body),
    url: stringOrNull(obj.url),
    key: `${row.host}:correspondence:${row.key}`,
  };
}

function launchThreadEntry(
  row: StampedThreadRow,
  obj: Record<string, unknown>,
  filter: ThreadFilter,
  atDefault: string,
): FeedThreadEntry | null {
  const matchesPr = filter.pr != null && obj.pr === filter.pr;
  const matchesItem = filter.item != null && obj.item === filter.item;
  if (!matchesPr && !matchesItem) return null;
  const action = stringOrNull(obj.action) ?? "launch";
  const result = stringOrNull(obj.result);
  return {
    at: stringOrNull(obj.createdAt) ?? atDefault,
    kind: "launch",
    host: row.host,
    hostName: row.hostName,
    author: stringOrNull(obj.account),
    summary: result ? `${action}: ${result}` : `${action}: started`,
    body: null,
    url: null,
    key: `${row.host}:launch:${row.key}`,
  };
}

function pickupThreadEntry(
  row: StampedThreadRow,
  obj: Record<string, unknown>,
  filter: ThreadFilter,
  atDefault: string,
): FeedThreadEntry | null {
  if (filter.item == null || obj.item !== filter.item) return null;
  const result = stringOrNull(obj.result);
  return {
    at: stringOrNull(obj.claimedAt) ?? atDefault,
    kind: "pickup",
    host: row.host,
    hostName: row.hostName,
    author: null,
    summary: result ? `pickup: ${result}` : "pickup: in progress",
    body: null,
    url: null,
    key: `${row.host}:pickup:${row.key}`,
  };
}

function outcomeThreadEntry(
  row: StampedThreadRow,
  obj: Record<string, unknown>,
  filter: ThreadFilter,
  prTarget: string | null,
  atDefault: string,
): FeedThreadEntry | null {
  const target = stringOrNull(obj.target);
  if (target === null || ![prTarget, filter.item].includes(target)) return null;
  const cls = stringOrNull(obj.class) ?? stringOrNull(obj.event) ?? "outcome";
  return {
    at: stringOrNull(obj.at) ?? atDefault,
    kind: "outcome",
    host: row.host,
    hostName: row.hostName,
    // A run's row whose account this viewer may not read holds an empty one.
    author: stringOrNull(obj.account) || null,
    summary: `${stringOrNull(obj.stage) ?? "dispatch"}: ${cls}`,
    body: stringOrNull(obj.reason),
    url: stringOrNull(obj.url),
    key: `${row.host}:outcome:${row.key}`,
  };
}

function ledgerThreadEntry(
  row: StampedThreadRow,
  obj: Record<string, unknown>,
  filter: ThreadFilter,
  atDefault: string,
): FeedThreadEntry | null {
  if (filter.pr == null || Number(row.key) !== filter.pr) return null;
  const status = stringOrNull(obj.status) ?? "recorded";
  return {
    at: stringOrNull(obj.updatedAt) ?? atDefault,
    kind: "ledger",
    host: row.host,
    hostName: row.hostName,
    author: null,
    summary: `drive ledger: ${status}`,
    body: null,
    url: null,
    key: `${row.host}:ledger:${row.key}`,
  };
}

function entryForRow(
  row: StampedThreadRow,
  filter: ThreadFilter,
  prTarget: string | null,
): FeedThreadEntry | null {
  const obj = parseJsonObject(row.body);
  if (obj === null) return null;
  const atDefault = isoFromMs(row.reportedAt);
  switch (row.kind) {
    case "correspondence":
      return correspondenceEntry(row, obj, filter, atDefault);
    case "launch":
      return launchThreadEntry(row, obj, filter, atDefault);
    case "pickup-progress":
      return pickupThreadEntry(row, obj, filter, atDefault);
    case "outcome":
      return outcomeThreadEntry(row, obj, filter, prTarget, atDefault);
    case "drive-ledger":
      return ledgerThreadEntry(row, obj, filter, atDefault);
    default:
      return null;
  }
}

/**
 * Folds reported correspondence, launches, pickups, outcomes and drive
 * ledgers for one pull request or tracker item into chronological thread
 * entries. All text fields are kept verbatim as untrusted plain data.
 */
export function foldThreadEntries(
  rows: readonly StampedThreadRow[],
  filter: ThreadFilter,
): FeedThreadEntry[] {
  const entries: FeedThreadEntry[] = [];
  const prTarget = filter.pr != null ? `PR #${filter.pr}` : null;
  for (const row of rows) {
    const entry = entryForRow(row, filter, prTarget);
    if (entry !== null) entries.push(entry);
  }
  entries.sort(
    (a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key),
  );
  return entries;
}
