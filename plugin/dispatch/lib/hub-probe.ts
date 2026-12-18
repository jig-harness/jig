/**
 * An enrolled dispatcher's service probe jobs share one scope subscription.
 * One job holds the outbound call and wakes the changes it names. Sibling
 * jobs reuse the answer, including a failure, so each due service can fall
 * back on its own budget and interval in the same cycle. The feed carries
 * forge and Linear changes, never Jira's, so the Jira probe keeps its own
 * service. A queue's team is matched to the checkouts a tracker namespace
 * names it for. A checkout whose repository cannot be read is reported and
 * the cursor holds, rather than reading as a checkout no change names.
 */
import { join } from "node:path";
import {
  CHANGES_DEADLINE_MS,
  MAX_HOLD_MS,
} from "../../hub/core/change-request.ts";
import { CHANGES_BUSY_CODE, linearTeamOf } from "../../hub/core/host-wire.ts";
import { callHub } from "../../hub/host/client.ts";
import { readOwnerLeases } from "./hub-owner.ts";
import { repoSlug } from "../../hub/core/host-wire.ts";
import { readHubCredentials } from "../../hub/host/credentials.ts";
import { type Clock, systemClock } from "../../shared/clock.ts";
import { withFileLock } from "../../shared/file-lock.ts";
import { isRecord, isString, isStringArray } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { originRepoOutcome } from "../../shared/outbound/github-scope.ts";
import { inProbe } from "../../shared/outbound/probe-share.ts";
import { stateRoot } from "../receipts.ts";
import { entryName, probeScopes, readLinearScopes } from "./linear-scopes.ts";
import type { MachineConfig, MachineHub } from "./machine-config.ts";
import { ownerModeKnown } from "./hub-owner-mode.ts";
import { forgeProbeMs, jiraProbeMs, linearProbeMs } from "./probe-config.ts";
import { readProbeFile, writeProbeFile } from "./probe-file.ts";
import { failureText } from "../../shared/failure-text.ts";

const HUB_PROBE_DEADLINE_MS = CHANGES_DEADLINE_MS;
/** Network and busy-retry slack beyond the requested hold. */
const CALL_SLACK_MS = 5_000;
/** Headroom before the next scheduled probe tick for launcher startup, state writes and fallback probes. */
const HUB_HOLD_SCHEDULE_MARGIN_MS = 10_000;
/** Sibling jobs starting together can reuse this cycle's answer. */
const SHARE_ANSWER_MS = 5_000;
/** Minimum wait between `changes-busy` retries inside the same call deadline. */
const BUSY_RETRY_MS = 1_000;
/** Maximum `changes-busy` retries in one cycle before falling back. */
const BUSY_RETRIES = 5;
/** Maximum launcher deadline cushion for a held scope call plus publication. */
export const HUB_PROBE_WINDOW_MS = HUB_PROBE_DEADLINE_MS + 1_000;

const INVALID_CURSOR_CODE = "invalid-cursor";

/**
 * The services the feed carries. The hub supplies forge and Linear changes
 * and has no Jira partition, so a Jira probe keeps its own service beside
 * the feed.
 */
const HUB_PROBE_SERVICES = ["forge", "linear"] as const;
export type HubProbeService = (typeof HUB_PROBE_SERVICES)[number];

type FeedOutcome =
  | { ok: true; value: unknown }
  | {
      ok: false;
      failure: { code: string; reason: string; protocolCode?: string };
    };

interface Feed {
  host: string;
  read(cursor: string | null, holdMs: number): Promise<FeedOutcome>;
  renewOwners?(repositories: readonly string[]): Promise<Outcome<void>>;
}

export interface HubProbeDeps {
  dir?: string;
  clock: Pick<Clock, "now">;
  open(target: MachineHub): Outcome<Feed | null>;
  slug(path: string): Outcome<string | null, "unreadable">;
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
  startedAt: number;
  checkedAt: number;
  service: HubProbeService;
  unavailable?: string;
  ownerRenewal?: string;
}

export type HubProbeReport = { ownerRenewal?: string } & (
  | { service: "hub"; status: "shared" | "busy" }
  | {
      service: "hub";
      status: "unavailable";
      reason: string;
      unkept?: string;
    }
  | {
      service: "hub";
      status: "probed";
      paths: string[];
      wakes?: Record<string, string>;
      unkept?: string;
    }
);

function shortestEnabledIntervalMs(machine: MachineConfig): number {
  const enabled = [
    forgeProbeMs(machine),
    linearProbeMs(machine),
    jiraProbeMs(machine),
  ].filter((ms): ms is number => ms !== null && ms > 0);
  return enabled.length === 0 ? 60_000 : Math.min(...enabled);
}

/** Longest hold a scheduled probe asks for: bounded by both the hub's ceiling and the shortest enabled probe interval. */
function probeHoldMs(machine: MachineConfig): number {
  const intervalMs = shortestEnabledIntervalMs(machine);
  return Math.max(
    0,
    Math.min(
      MAX_HOLD_MS,
      intervalMs - HUB_HOLD_SCHEDULE_MARGIN_MS - CALL_SLACK_MS,
    ),
  );
}

/** Call deadline for a hub `changes` request with the given hold duration. */
export function hubCallDeadlineMs(holdMs: number): number {
  return Math.min(HUB_PROBE_DEADLINE_MS, Math.max(0, holdMs) + CALL_SLACK_MS);
}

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
    ...(ownerModeKnown(stateRoot(), target.fingerprint)
      ? {
          async renewOwners(repositories: readonly string[]) {
            if (repositories.length === 0) return ok(undefined);
            // A probe never starts owner effects and its feed can still answer
            // if renewal fails. An applying tick asks again before each effect.
            const renewed = await callHub(
              target,
              "renew",
              {
                leases: [],
                ownerRepositories: repositories,
              },
              { credential: enrolled.credential },
            );
            if (!renewed.ok) return renewed;
            const answer = readOwnerLeases(renewed.value.body, enrolled.host);
            return answer === null
              ? failed(
                  "invalid-owner-renewal",
                  "the hub returned an invalid owner renewal",
                )
              : ok(undefined);
          },
        }
      : {}),
    async read(cursor, holdMs) {
      const stopAt = performance.now() + hubCallDeadlineMs(holdMs);
      let busyAttempts = 0;
      for (;;) {
        const remaining = Math.max(1, Math.floor(stopAt - performance.now()));
        const answer = await callHub<unknown>(
          target,
          "changes",
          {
            scope: true,
            ...(cursor === null ? {} : { cursor }),
            holdMs: Math.max(0, Math.min(holdMs, remaining - CALL_SLACK_MS)),
          },
          { credential: enrolled.credential, timeoutMs: remaining },
        );
        if (answer.ok) return ok(answer.value.body);
        const waitMs = Math.max(
          BUSY_RETRY_MS,
          answer.failure.retryAfterMs ?? BUSY_RETRY_MS,
        );
        if (
          answer.failure.protocolCode !== CHANGES_BUSY_CODE ||
          ++busyAttempts > BUSY_RETRIES ||
          performance.now() + waitMs >= stopAt
        )
          return answer;
        await systemClock.sleep(waitMs);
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

function isHubProbeService(value: unknown): value is HubProbeService {
  return (
    isString(value) && (HUB_PROBE_SERVICES as readonly string[]).includes(value)
  );
}

function validState(state: unknown, key: string): state is FeedState {
  return (
    isRecord(state) &&
    state.v === 1 &&
    state.key === key &&
    (state.cursor === null || isString(state.cursor)) &&
    Number.isSafeInteger(state.startedAt) &&
    Number.isSafeInteger(state.checkedAt) &&
    isHubProbeService(state.service) &&
    (state.unavailable === undefined || isString(state.unavailable)) &&
    (state.ownerRenewal === undefined || isString(state.ownerRenewal))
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
 * Reuse an answer only for a sibling service that started in the same cycle
 * (near the call's start or while the call was in flight), never for the same
 * service and never across a timer boundary after a held call finished.
 */
function shared(
  state: FeedState | null,
  callerStartedAt: number,
  now: number,
  service: HubProbeService,
): HubProbeReport | null {
  if (
    state === null ||
    state.service === service ||
    state.checkedAt < state.startedAt ||
    now < state.checkedAt
  )
    return null;
  const duringCall =
    callerStartedAt >= state.startedAt && callerStartedAt <= state.checkedAt;
  const sameStart =
    Math.abs(callerStartedAt - state.startedAt) < SHARE_ANSWER_MS;
  if (!duringCall && !sameStart) return null;
  const report: HubProbeReport =
    state.unavailable === undefined
      ? { service: "hub", status: "shared" }
      : unavailable(state.unavailable);
  if (state.ownerRenewal !== undefined)
    report.ownerRenewal = state.ownerRenewal;
  return report;
}

/**
 * Match Linear queues to dispatching checkouts using their defaults and tick
 * records. A `serve_defaults` key names a tracker namespace (`linear:eng`)
 * and the feed names the team itself (`ENG`), so both are read as the team
 * the hub compares; another tracker's namespace names none.
 */
function addQueuePaths(
  queues: Set<string>,
  active: Set<string>,
  machine: MachineConfig,
  deps: HubProbeDeps,
  matches: Set<string>,
): string | undefined {
  for (const [namespace, path] of Object.entries(machine.serveDefaults ?? {})) {
    const team = linearTeamOf(namespace);
    if (team !== null && active.has(path) && queues.has(team.toLowerCase()))
      matches.add(path);
  }
  const register = deps.linearScopes();
  if (!register.ok) return register.failure.reason;
  const scopes = probeScopes(register.value, [...active], deps.clock.now());
  for (const scope of scopes.filter((scope) =>
    queues.has(scope.team.toLowerCase()),
  ))
    for (const path of scope.paths) matches.add(path);
  // A dropped entry that a dispatched checkout names is an incomplete
  // mapping: its change may be the one the queue names. One that names no
  // dispatched checkout cannot be — its file is named by a digest of the
  // path it was written for, so a register's corrupt file for a checkout
  // this machine has since removed would otherwise hold the cursor on
  // every page, forever.
  const named = new Set([...active].map(entryName));
  const dropped = register.value.dropped.filter((name) => named.has(name));
  return dropped.length === 0
    ? undefined
    : `the Linear scope entries ${dropped.join(", ")} could not be read, so a queue's checkout could not be matched and the hub cursor was held for the next probe`;
}

/**
 * Only configured checkouts with a stage can be woken, each path at most
 * once. A checkout whose repository cannot be read is reported, not
 * skipped: the change might be its own, and the caller holds the cursor so
 * the next probe reads that page again.
 */
function wakePaths(
  names: FeedNames,
  machine: MachineConfig,
  deps: HubProbeDeps,
): { paths: string[]; unkept?: string } {
  const active = new Set(
    machine.repositories.filter((r) => r.stages.length > 0).map((r) => r.path),
  );
  const matches = new Set<string>();
  const unreadable: string[] = [];
  if (names.repositories.size > 0)
    for (const path of active) {
      const repo = deps.slug(path);
      if (!repo.ok) unreadable.push(path);
      else if (
        repo.value !== null &&
        names.repositories.has(repo.value.toLowerCase())
      )
        matches.add(path);
    }
  const queueError =
    names.queues.size === 0
      ? undefined
      : addQueuePaths(names.queues, active, machine, deps, matches);
  const paths = [...matches].sort((a, b) => a.localeCompare(b));
  const unreadableError =
    unreadable.length === 0
      ? undefined
      : `the repository of ${unreadable.join(", ")} could not be read, so the hub cursor was held for the next probe`;
  const unkept = [unreadableError, queueError]
    .filter((reason): reason is string => reason !== undefined)
    .join("; ");
  return unkept === "" ? { paths } : { paths, unkept };
}

interface FeedCycle {
  report: HubProbeReport;
  /** Wait out the durable wake requests, after releasing the feed lock. */
  finish?: () => Promise<void>;
}

async function renewOwnerProbe(
  machine: MachineConfig,
  deps: HubProbeDeps,
  feed: Feed,
): Promise<Outcome<void>> {
  if (feed.renewOwners === undefined) return ok(undefined);
  const repositories = new Set<string>();
  let unreadable: string | undefined;
  for (const { path } of machine.repositories.slice(0, 500)) {
    const found = deps.slug(path);
    const repository =
      found.ok && found.value !== null ? repoSlug(found.value) : null;
    if (repository === null) {
      const reason = found.ok
        ? "no valid repository was found"
        : found.failure.reason;
      unreadable ??= `could not identify the owner checkout at ${path}: ${reason}`;
    } else {
      repositories.add(repository);
    }
  }
  const renewed = await feed.renewOwners([...repositories]);
  if (unreadable === undefined) return renewed;
  return failed(
    "owner-checkout-unreadable",
    renewed.ok
      ? unreadable
      : `${unreadable}. Renewal failed: ${renewed.failure.reason}`,
  );
}

/** A receipt's feed and lease renewal have independent results. */
async function probeReads(
  machine: MachineConfig,
  deps: HubProbeDeps,
  feed: Feed,
  cursor: string | null,
  holdMs: number,
  apply: boolean,
) {
  const [answer, renewed] = await inProbe(() =>
    Promise.all([
      feed.read(cursor, holdMs),
      apply
        ? renewOwnerProbe(machine, deps, feed)
        : Promise.resolve(ok(undefined)),
    ]),
  );
  return {
    answer,
    ownerResult: renewed.ok ? {} : { ownerRenewal: renewed.failure.reason },
  };
}

async function probeOnce(
  machine: MachineConfig,
  apply: boolean,
  deps: HubProbeDeps,
  feed: Feed,
  file: string,
  key: string,
  previous: FeedState | null,
  service: HubProbeService,
): Promise<FeedCycle> {
  const cursor = previous?.cursor ?? null;
  const callStartedAt = deps.clock.now();
  const holdMs = apply && cursor !== null ? probeHoldMs(machine) : 0;
  const { answer, ownerResult } = await probeReads(
    machine,
    deps,
    feed,
    cursor,
    holdMs,
    apply,
  );
  const names = answer.ok ? feedNames(answer.value) : null;
  const checkedAt = deps.clock.now();
  if (names === null) {
    const reason = answer.ok
      ? "the hub's change feed returned an invalid answer"
      : answer.failure.reason;
    const nextCursor =
      !answer.ok && answer.failure.protocolCode === INVALID_CURSOR_CODE
        ? null
        : cursor;
    if (!apply) return { report: unavailable(reason) };
    const kept = writeProbeFile(file, {
      v: 1,
      key,
      cursor: nextCursor,
      startedAt: callStartedAt,
      checkedAt,
      service,
      unavailable: reason,
      ...ownerResult,
    });
    if (kept.ok) return { report: { ...unavailable(reason), ...ownerResult } };
    return {
      report: {
        service: "hub",
        status: "unavailable",
        reason,
        unkept: kept.failure.reason,
        ...ownerResult,
      },
    };
  }

  const report: HubProbeReport = {
    service: "hub",
    status: "probed",
    ...ownerResult,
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
      startedAt: callStartedAt,
      checkedAt,
      service,
      ...ownerResult,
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
  service: HubProbeService = "forge",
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
    (
      await probeOnce(
        machine,
        false,
        deps,
        feed,
        file,
        key,
        previous(),
        service,
      )
    ).report;
  if (!apply) return preview();

  const startedAt = deps.clock.now();
  const recent = () => shared(previous(), startedAt, deps.clock.now(), service);
  const reused = recent();
  if (reused !== null) return reused;

  const lockWaitMs = hubCallDeadlineMs(probeHoldMs(machine)) + 1_000;
  let entered = false;
  let locked: { value: FeedCycle } | null;
  try {
    locked = await withFileLock(
      file,
      async () => {
        entered = true;
        const held = previous();
        const reused = shared(held, startedAt, deps.clock.now(), service);
        return reused === null
          ? probeOnce(machine, true, deps, feed, file, key, held, service)
          : { report: reused };
      },
      { root: dir, name: "hub-probe", waitMs: lockWaitMs },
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
  slug: originRepoOutcome,
  linearScopes: readLinearScopes,
};
