/**
 * An enrolled dispatcher's service probe jobs share one scope subscription.
 * One job holds the outbound call and wakes the changes it names. Sibling
 * jobs that start with that call reuse its answer, including a failure, so
 * each due service can fall back on its own budget and interval in the same
 * cycle; a job that starts later reads for itself. While the ticks a job
 * woke run in its process, the job keeps reading the feed, so a long tick
 * does not hold the next feed call back until its timer fires again.
 */
import { join } from "node:path";
import { callHub } from "../../hub/host/client.ts";
import { readHubCredentials } from "../../hub/host/credentials.ts";
import { CHANGES_BUSY_CODE } from "../../hub/core/host-wire.ts";
import {
  MAX_HOLD_MS,
  CHANGES_DEADLINE_MS,
} from "../../hub/core/change-request.ts";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { withFileLock } from "../../shared/file-lock.ts";
import { isRecord, isString, isStringArray } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { originRepo } from "../../shared/outbound/github-scope.ts";
import { inProbe } from "../../shared/outbound/probe-share.ts";
import { stateRoot } from "../receipts.ts";
import { probeScopes, readLinearScopes } from "./linear-scopes.ts";
import type { MachineConfig, MachineHub } from "./machine-config.ts";
import { readProbeFile, writeProbeFile } from "./probe-file.ts";
import { failureText } from "./text.ts";

const HUB_PROBE_DEADLINE_MS = CHANGES_DEADLINE_MS;
/** Sibling jobs starting within this long after a read began reuse its answer. */
const SHARE_ANSWER_MS = 5_000;
/** The least time between two feed reads a job makes while its woken ticks run. */
export const FOLLOW_SPACING_MS = 5_000;
/** Pool briefly contended `changes` calls inside the same call deadline. */
const BUSY_RETRY_MS = 1_000;
/** Leave a completed call time to publish what it saw before a sibling gives up. */
export const HUB_PROBE_WINDOW_MS = HUB_PROBE_DEADLINE_MS + 1_000;

interface Feed {
  host: string;
  read(cursor: string | null, holdMs: number): Promise<Outcome<unknown>>;
}

export interface HubProbeDeps {
  dir?: string;
  clock: Pick<Clock, "now">;
  /** Waits between the feed reads made while woken ticks run. */
  sleep?: Clock["sleep"];
  /** How long after it starts a job may begin feed reads while its woken ticks run. */
  followMs?: number;
  open(target: MachineHub): Outcome<Feed | null>;
  slug(path: string): string | null;
  linearScopes: typeof readLinearScopes;
  requestWake(
    path: string,
    reason: string,
    by: string,
  ): Outcome<() => Promise<Outcome<string>>>;
}

interface FeedNames {
  cursor: string;
  repositories: Set<string>;
  queues: Set<string>;
}

interface FeedState {
  v: 1;
  key: string;
  cursor: string | null;
  /** When the read that gave this state began; a state without it is never reused. */
  readAt?: number;
  checkedAt: number;
  unavailable?: string;
}

export type HubProbeReport =
  | { service: "hub"; status: "shared" | "busy" }
  | { service: "hub"; status: "unavailable"; reason: string }
  | {
      service: "hub";
      status: "probed";
      paths: string[];
      wakes?: Record<string, string>;
      unkept?: string;
    };

/** A credential belongs to one pinned hub. Only that enrollment may hold the scope feed. */
function openFeed(target: MachineHub): Outcome<Feed | null> {
  const credentials = readHubCredentials();
  if (!credentials.ok) return credentials;
  const enrolled = credentials.value;
  if (enrolled === null) return ok(null);
  if (
    enrolled.url !== target.url ||
    enrolled.fingerprint !== target.fingerprint
  )
    return failed("unusable", "the enrollment names another hub");
  return ok({
    host: enrolled.host,
    async read(cursor, holdMs) {
      const stopAt = performance.now() + HUB_PROBE_DEADLINE_MS;
      let nextCursor = cursor;
      let nextHoldMs = holdMs;
      for (;;) {
        const remaining = Math.max(1, Math.floor(stopAt - performance.now()));
        const answer = await callHub<unknown>(
          target,
          "changes",
          {
            scope: true,
            ...(nextCursor === null ? {} : { cursor: nextCursor }),
            holdMs: Math.max(0, Math.min(nextHoldMs, remaining - 5_000)),
          },
          { credential: enrolled.credential, timeoutMs: remaining },
        );
        if (answer.ok) return ok(answer.value.body);
        if (
          answer.failure.protocolCode === "invalid-cursor" &&
          nextCursor !== null &&
          performance.now() < stopAt
        ) {
          nextCursor = null;
          nextHoldMs = 0;
          continue;
        }
        const retryMs = Math.max(
          1,
          answer.failure.retryAfterMs ?? BUSY_RETRY_MS,
        );
        if (
          answer.failure.protocolCode !== CHANGES_BUSY_CODE ||
          performance.now() + retryMs >= stopAt
        )
          return answer;
        await systemClock.sleep(retryMs);
      }
    },
  });
}

type ChangeScopes = Omit<FeedNames, "cursor">;

function resyncScopes(value: unknown): ChangeScopes | null {
  if (value === undefined)
    return { repositories: new Set(), queues: new Set() };
  if (
    !isRecord(value) ||
    !isStringArray(value.repositories) ||
    !isStringArray(value.queues)
  )
    return null;
  return {
    repositories: new Set(value.repositories.map((repo) => repo.toLowerCase())),
    queues: new Set(value.queues.map((queue) => queue.toLowerCase())),
  };
}

function addChangedScopes(changes: unknown[], scopes: ChangeScopes): boolean {
  for (const change of changes) {
    if (!isRecord(change)) return false;
    if (isString(change.repository) && change.repository !== "")
      scopes.repositories.add(change.repository.toLowerCase());
    else if (isString(change.queue) && change.queue !== "")
      scopes.queues.add(change.queue.toLowerCase());
    else return false;
  }
  return true;
}

/** Repository and queue names from a change page, including any resynchronization. */
function feedNames(body: unknown): FeedNames | null {
  if (
    !isRecord(body) ||
    !isString(body.cursor) ||
    body.cursor === "" ||
    !Array.isArray(body.changes)
  )
    return null;
  const scopes = resyncScopes(body.resync);
  if (scopes === null || !addChangedScopes(body.changes, scopes)) return null;
  return { cursor: body.cursor, ...scopes };
}

function validState(state: unknown, key: string): state is FeedState {
  return (
    isRecord(state) &&
    state.v === 1 &&
    state.key === key &&
    (state.cursor === null || isString(state.cursor)) &&
    Number.isSafeInteger(state.checkedAt) &&
    (state.readAt === undefined || Number.isSafeInteger(state.readAt)) &&
    (state.unavailable === undefined || isString(state.unavailable))
  );
}

function readState(file: string, key: string): FeedState | null {
  const read = readProbeFile(file);
  return read.ok && validState(read.value, key) ? read.value : null;
}

function unavailable(reason: string): HubProbeReport {
  return { service: "hub", status: "unavailable", reason };
}

/**
 * The answer of a read that began with this job, for a sibling started by
 * the same timer boundary. The window runs from the read's start, not its
 * end, so a held read that ends near the next boundary is not reused by the
 * next cycle's jobs.
 */
function shared(
  state: FeedState | null,
  startedAt: number,
  now: number,
): HubProbeReport | null {
  if (
    state?.readAt === undefined ||
    now < state.checkedAt ||
    startedAt - state.readAt >= SHARE_ANSWER_MS
  )
    return null;
  return state.unavailable === undefined
    ? { service: "hub", status: "shared" }
    : unavailable(state.unavailable);
}

/** Match Linear queues to dispatching checkouts using their defaults and tick records. */
function addQueuePaths(
  queues: Set<string>,
  active: Set<string>,
  machine: MachineConfig,
  deps: HubProbeDeps,
  matches: Set<string>,
): string | undefined {
  for (const [queue, path] of Object.entries(machine.serveDefaults ?? {}))
    if (active.has(path) && queues.has(queue.toLowerCase())) matches.add(path);
  const register = deps.linearScopes();
  if (!register.ok) return register.failure.reason;
  const scopes = probeScopes(register.value, [...active], deps.clock.now());
  for (const scope of scopes.filter((scope) =>
    queues.has(scope.team.toLowerCase()),
  ))
    for (const path of scope.paths) matches.add(path);
  return undefined;
}

/** Only configured checkouts with a stage can be woken, each path at most once. */
function wakePaths(
  names: FeedNames,
  machine: MachineConfig,
  deps: HubProbeDeps,
): { paths: string[]; unkept?: string } {
  const active = new Set(
    machine.repositories.filter((r) => r.stages.length > 0).map((r) => r.path),
  );
  const matches = new Set<string>();
  if (names.repositories.size > 0)
    for (const path of active) {
      const repo = deps.slug(path);
      if (repo !== null && names.repositories.has(repo.toLowerCase()))
        matches.add(path);
    }
  const unkept =
    names.queues.size === 0
      ? undefined
      : addQueuePaths(names.queues, active, machine, deps, matches);
  const paths = [...matches].sort();
  return unkept === undefined ? { paths } : { paths, unkept };
}

interface FeedCycle {
  report: HubProbeReport;
  /** Wait out the durable wake requests, after releasing the feed lock. */
  finish?: () => Promise<void>;
}

async function probeOnce(
  machine: MachineConfig,
  apply: boolean,
  deps: HubProbeDeps,
  feed: Feed,
  file: string,
  key: string,
  previous: FeedState | null,
): Promise<FeedCycle> {
  const cursor = previous?.cursor ?? null;
  const readAt = deps.clock.now();
  const answer = await inProbe(() =>
    feed.read(cursor, apply && cursor !== null ? MAX_HOLD_MS : 0),
  );
  const names = answer.ok ? feedNames(answer.value) : null;
  const checkedAt = deps.clock.now();
  if (names === null) {
    const reason = answer.ok
      ? "the hub's change feed returned an invalid answer"
      : answer.failure.reason;
    if (apply)
      writeProbeFile(file, {
        v: 1,
        key,
        cursor,
        readAt,
        checkedAt,
        unavailable: reason,
      });
    return { report: unavailable(reason) };
  }

  const report: HubProbeReport = {
    service: "hub",
    status: "probed",
    ...wakePaths(names, machine, deps),
  };
  if (!apply) return { report };

  return applyFeed(
    report,
    deps.requestWake,
    file,
    {
      v: 1,
      key,
      cursor: names.cursor,
      readAt,
      checkedAt,
    },
    cursor,
  );
}

type AppliedReport = Extract<HubProbeReport, { status: "probed" }>;

function applyFeed(
  report: AppliedReport,
  requestWake: HubProbeDeps["requestWake"],
  file: string,
  state: FeedState,
  previousCursor: string | null,
): FeedCycle {
  const requests = report.paths.map((path) => ({
    path,
    request: requestWake(
      path,
      "probe: the hub's change feed named this repository",
      "probe:hub",
    ),
  }));
  if (requests.some(({ request }) => !request.ok))
    report.unkept ??=
      "a wake did not record, so the hub cursor was held for the next probe";
  const kept = writeProbeFile(file, {
    ...state,
    cursor: report.unkept === undefined ? state.cursor : previousCursor,
  });
  if (!kept.ok) report.unkept ??= kept.failure.reason;

  return {
    report,
    async finish() {
      const wakes = await Promise.all(
        requests.map(async ({ path, request }) => ({
          path,
          result: request.ok ? await request.value() : request,
        })),
      );
      report.wakes = Object.fromEntries(
        wakes.map(({ path, result }) => [
          path,
          result.ok ? result.value : result.failure.reason,
        ]),
      );
      if (wakes.some(({ result }) => !result.ok))
        report.unkept ??=
          "a woken tick did not start after the probe recorded its wake";
    },
  };
}

interface FeedJob {
  machine: MachineConfig;
  deps: HubProbeDeps;
  feed: Feed;
  file: string;
  dir: string;
  key: string;
}

type LockedCycle = { cycle: FeedCycle | null } | { lockFailed: unknown };

/**
 * One applying cycle under the feed lock: a null cycle when another job held
 * the lock past the window, `lockFailed` when the lock itself failed. A
 * failure inside the cycle is a defect and propagates. A job's own later
 * reads (`startedAt` null) reuse no answer.
 */
async function lockedCycle(
  job: FeedJob,
  startedAt: number | null,
): Promise<LockedCycle> {
  let entered = false;
  let locked: { value: FeedCycle } | null;
  try {
    locked = await withFileLock(
      job.file,
      async () => {
        entered = true;
        const held = readState(job.file, job.key);
        const reused =
          startedAt === null
            ? null
            : shared(held, startedAt, job.deps.clock.now());
        return reused === null
          ? probeOnce(
              job.machine,
              true,
              job.deps,
              job.feed,
              job.file,
              job.key,
              held,
            )
          : { report: reused };
      },
      { root: job.dir, name: "hub-probe", waitMs: HUB_PROBE_WINDOW_MS },
    );
  } catch (error) {
    if (entered) throw error;
    return { lockFailed: error };
  }
  return { cycle: locked === null ? null : locked.value };
}

function mergeReports(reports: AppliedReport[]): AppliedReport {
  const [first, ...rest] = reports;
  if (first === undefined)
    return { service: "hub", status: "probed", paths: [] };
  const paths = new Set(first.paths);
  const wakes = { ...first.wakes };
  let unkept = first.unkept;
  for (const report of rest) {
    for (const path of report.paths) paths.add(path);
    for (const [path, wake] of Object.entries(report.wakes ?? {}))
      wakes[path] ??= wake;
    unkept ??= report.unkept;
  }
  return {
    ...first,
    paths: [...paths].sort(),
    ...(first.wakes === undefined && rest.every((r) => r.wakes === undefined)
      ? {}
      : { wakes }),
    ...(unkept === undefined ? {} : { unkept }),
  };
}

/**
 * Keep reading the feed while the ticks this job woke run, waking what each
 * read names, so the scheduler's next run of this job is not the next feed
 * read. Reads begin at least `FOLLOW_SPACING_MS` apart, none after
 * `followUntil`, and stop when the hub does not answer or the lock fails;
 * the job then waits for every waiter it started.
 */
async function follow(
  job: FeedJob,
  first: FeedCycle,
  followUntil: number,
): Promise<AppliedReport[]> {
  const sleep = job.deps.sleep ?? systemClock.sleep;
  const reports: AppliedReport[] = [];
  const running = new Set<Promise<void>>();
  const track = (cycle: FeedCycle) => {
    if (cycle.report.status === "probed") reports.push(cycle.report);
    if (cycle.finish === undefined) return;
    const done = cycle.finish().finally(() => running.delete(done));
    running.add(done);
  };
  track(first);
  while (running.size > 0 && job.deps.clock.now() < followUntil) {
    const spacing = new AbortController();
    const idle = Promise.all(running).then(() => "done" as const);
    const next = await Promise.race([
      idle,
      sleep(FOLLOW_SPACING_MS, spacing.signal).then(() => "read" as const),
    ]);
    spacing.abort();
    if (next === "done" || job.deps.clock.now() >= followUntil) break;
    const read = await lockedCycle(job, null);
    if ("lockFailed" in read) break;
    if (read.cycle?.report.status === "unavailable") break;
    if (read.cycle !== null) track(read.cycle);
  }
  await Promise.all(running);
  return reports;
}

/** One host-scope feed read. A null result is a machine without enrollment. */
export async function probeHub(
  machine: MachineConfig,
  apply: boolean,
  deps: HubProbeDeps,
): Promise<HubProbeReport | null> {
  if (machine.hub === undefined) return null;
  const opened = deps.open(machine.hub);
  if (!opened.ok) return unavailable(opened.failure.reason);
  const feed = opened.value;
  if (feed === null) return null;
  const key = JSON.stringify([
    machine.hub.url,
    machine.hub.fingerprint,
    feed.host,
  ]);
  const dir = deps.dir ?? join(stateRoot(), "probe", "hub");
  const file = join(dir, "state.json");
  const previous = () => readState(file, key);
  const preview = async () =>
    (await probeOnce(machine, false, deps, feed, file, key, previous())).report;
  if (!apply) return preview();

  const startedAt = deps.clock.now();
  const recent = () => shared(previous(), startedAt, deps.clock.now());
  const reused = recent();
  if (reused !== null) return reused;

  const job: FeedJob = { machine, deps, feed, file, dir, key };
  const read = await lockedCycle(job, startedAt);
  if ("lockFailed" in read) {
    const report = await preview();
    if (report.status === "probed") {
      report.paths = [];
      report.unkept = `the hub probe's state could not be locked: ${failureText(read.lockFailed)}`;
    }
    return report;
  }
  const locked = read.cycle;
  if (locked === null) return recent() ?? { service: "hub", status: "busy" };
  if (locked.report.status !== "probed") return locked.report;
  const followUntil = startedAt + (deps.followMs ?? 0);
  return mergeReports(await follow(job, locked, followUntil));
}

export const liveHubProbe: Omit<HubProbeDeps, "requestWake"> = {
  clock: systemClock,
  open: openFeed,
  slug: originRepo,
  linearScopes: readLinearScopes,
};
