/**
 * An enrolled dispatcher's service probe jobs share one scope subscription.
 * One job holds the outbound call and wakes the changes it names. Sibling
 * jobs reuse the answer, including a failure, so each due service can fall
 * back on its own budget and interval in the same cycle.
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
/** Sibling jobs starting together can reuse this cycle's answer. */
const SHARE_ANSWER_MS = 5_000;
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
      for (;;) {
        const remaining = Math.max(1, Math.floor(stopAt - performance.now()));
        const answer = await callHub<unknown>(
          target,
          "changes",
          {
            scope: true,
            ...(cursor === null ? {} : { cursor }),
            holdMs: Math.max(0, Math.min(holdMs, remaining - 5_000)),
          },
          { credential: enrolled.credential, timeoutMs: remaining },
        );
        if (answer.ok) return ok(answer.value.body);
        if (
          answer.failure.protocolCode !== CHANGES_BUSY_CODE ||
          performance.now() + BUSY_RETRY_MS >= stopAt
        )
          return answer;
        await systemClock.sleep(BUSY_RETRY_MS);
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
    if (isString(change.repository))
      scopes.repositories.add(change.repository.toLowerCase());
    else if (isString(change.queue))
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

function shared(
  state: FeedState | null,
  startedAt: number,
  now: number,
): HubProbeReport | null {
  if (
    state === null ||
    now < state.checkedAt ||
    startedAt - state.checkedAt >= SHARE_ANSWER_MS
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

  let entered = false;
  let locked: { value: FeedCycle } | null;
  try {
    locked = await withFileLock(
      file,
      async () => {
        entered = true;
        const held = previous();
        const reused = shared(held, startedAt, deps.clock.now());
        return reused === null
          ? probeOnce(machine, true, deps, feed, file, key, held)
          : { report: reused };
      },
      { root: dir, name: "hub-probe", waitMs: HUB_PROBE_WINDOW_MS },
    );
  } catch (error) {
    if (entered) throw error;
    const report = await preview();
    if (report.status === "probed") {
      report.paths = [];
      report.unkept = `the hub probe's state could not be locked: ${failureText(error)}`;
    }
    return report;
  }
  if (locked === null) return recent() ?? { service: "hub", status: "busy" };
  await locked.value.finish?.();
  return locked.value.report;
}

export const liveHubProbe: Omit<HubProbeDeps, "requestWake"> = {
  clock: systemClock,
  open: openFeed,
  slug: originRepo,
  linearScopes: readLinearScopes,
};
