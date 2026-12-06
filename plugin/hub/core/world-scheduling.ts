import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { listHosts } from "./host-operations.ts";
import { MARKED_JOB } from "./world-marked.ts";
import { readJob } from "./operations.ts";
import { runJob, type StepResult } from "./jobs.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import type { JobHandler } from "./scheduling.ts";
import type { UnitContext } from "./unit.ts";
import {
  clearDriveReports,
  listTargets,
  noteDriveReports,
  queueTarget,
  readDriveReports,
  readWorldTargets,
} from "./world-operations.ts";
import { stepWorldInventory } from "./world-inventory.ts";
import { withWorldReadLease } from "./world-read-lease.ts";
import type { WorldReader } from "./world-reader.ts";
import {
  ACTIVE_INTERVAL_MS,
  ACTIVE_REPORT_MS,
  refreshWorld,
  type WorldJobPorts,
} from "./world-refresh.ts";

export const ACTIVE_JOB = "world:active";
export const SWEEP_JOB = "world:sweep";
export const SWEEP_MS = 60 * 60_000;
const SWEEP_DEADLINE_MS = 15 * 60_000;
const CHUNK_MS = 30_000;
const CHUNK_SIZE = 50;
const POLL_MS = 2_000;

export async function scheduleWorldJobs(
  ports: Pick<HubPorts, "scheduling">,
  context: UnitContext,
  names: readonly string[],
): Promise<Outcome<void>> {
  for (const job of [ACTIVE_JOB, SWEEP_JOB, MARKED_JOB]) {
    if (!names.includes(job)) continue;
    const scheduled = await ports.scheduling.schedule(context, job, {
      everyMs: POLL_MS,
    });
    if (!scheduled.ok) return scheduled;
  }
  return ok(undefined);
}

type Host = { readonly host: string; readonly repositories: readonly string[] };
type Walk = {
  readonly startedAt: number;
  readonly repositories: readonly string[];
  readonly missed: boolean;
};
type Idle = { readonly phase: "idle"; readonly nextAt: number };
type DriveReport = {
  readonly at: number;
  readonly generation: number;
  readonly active: boolean;
};
type Drives = Readonly<Record<string, Readonly<Record<string, DriveReport>>>>;
type Reports = Walk & {
  readonly phase: "reports";
  readonly hosts: readonly Host[];
  readonly host: number;
  readonly cursor: { readonly at: number; readonly row: number } | null;
  readonly drives: Drives;
};
type DriveSnapshot = Walk & {
  readonly phase: "drive-snapshot";
  readonly drives: Drives;
  readonly repository: number;
  readonly offset: number;
};
type Repositories = Walk & {
  readonly phase: "repositories";
  readonly repository: number;
  /** Null before reading the repository's inventory, then a pull-request cursor. */
  readonly after: string | null;
};
type Teams = {
  readonly phase: "teams";
  readonly startedAt: number;
  readonly team: number;
  readonly missed: boolean;
};
type Progress = Idle | Reports | DriveSnapshot | Repositories | Teams;
type Move = Outcome<StepResult<Progress>>;

export interface ReconciliationOptions {
  readonly github: boolean;
  readonly queues: readonly string[];
  /** Repository partitions already known from the world view or webhook intake. */
  readonly repositories: (context: UnitContext) => Outcome<readonly string[]>;
}

function nextRepositories(walk: Walk): Repositories {
  return {
    phase: "repositories",
    startedAt: walk.startedAt,
    repositories: walk.repositories,
    missed: walk.missed,
    repository: 0,
    after: null,
  };
}

async function startWalk(
  ports: WorldJobPorts,
  context: UnitContext,
  options: ReconciliationOptions,
  active: boolean,
): Promise<Move> {
  const at = ports.clock.now();
  const hosts = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    listHosts,
    null,
  );
  if (!hosts.ok) return hosts;
  const live = hosts.value
    .filter((host) => host.revokedAt === null && host.expiresAt > at)
    .map(({ host, scope }) => ({ host, repositories: scope.repositories }));
  const known = options.github ? options.repositories(context) : ok([]);
  if (!known.ok) return known;
  const walk = {
    startedAt: at,
    missed: false,
    repositories: options.github
      ? [
          ...new Set([
            ...known.value,
            ...live.flatMap((host) => host.repositories),
          ]),
        ].sort((left, right) => left.localeCompare(right))
      : [],
  };
  return ok({
    progress:
      active && options.github
        ? {
            ...walk,
            phase: "reports",
            hosts: live,
            host: 0,
            cursor: null,
            drives: {},
          }
        : nextRepositories(walk),
    done: false,
  });
}

async function noteReports(
  ports: WorldJobPorts,
  context: UnitContext,
  progress: Reports,
): Promise<Move> {
  const host = progress.hosts[progress.host];
  if (host === undefined)
    return ok({
      progress: {
        ...progress,
        phase: "drive-snapshot",
        repository: 0,
        offset: 0,
      },
      done: false,
    });
  const page = await ports.storage.run(
    context,
    hostPartition(host.host),
    readDriveReports,
    {
      since: 0,
      after: progress.cursor,
      limit: CHUNK_SIZE,
    },
  );
  if (!page.ok) return page;
  const drives = { ...progress.drives };
  for (const drive of page.value.drives) {
    if (!host.repositories.includes(drive.repository)) continue;
    const known = drives[drive.repository] ?? {};
    const target = `pull:${drive.pull}`;
    const held = known[target];
    if (held === undefined || newerDrive(drive, held))
      drives[drive.repository] = {
        ...known,
        [target]: {
          generation: drive.generation,
          active: drive.active,
          at: drive.at,
        },
      };
  }
  return ok({
    progress: {
      ...progress,
      host: progress.host + (page.value.next === null ? 1 : 0),
      cursor: page.value.next,
      drives,
    },
    done: false,
  });
}

function newerDrive(incoming: DriveReport, held: DriveReport): boolean {
  if (incoming.generation !== held.generation)
    return incoming.generation > held.generation;
  if (incoming.at !== held.at) return incoming.at > held.at;
  return !incoming.active;
}

async function projectDrives(
  ports: WorldJobPorts,
  context: UnitContext,
  progress: DriveSnapshot,
): Promise<Move> {
  const repository = progress.repositories[progress.repository];
  if (repository === undefined)
    return ok({ progress: nextRepositories(progress), done: false });
  const partition = repositoryPartition(repository);
  const known = progress.drives[repository] ?? {};
  const active = Object.keys(known).filter(
    (target) => known[target]?.active === true,
  );
  const targets = active.slice(progress.offset, progress.offset + CHUNK_SIZE);
  if (targets.length > 0) {
    const noted = await ports.storage.run(
      context,
      partition,
      noteDriveReports,
      {
        targets,
        at: progress.startedAt,
      },
    );
    if (!noted.ok) return noted;
  }
  const offset = progress.offset + targets.length;
  if (offset < active.length)
    return ok({ progress: { ...progress, offset }, done: false });
  const cleared = await ports.storage.run(
    context,
    partition,
    clearDriveReports,
    {
      before: progress.startedAt,
    },
  );
  return cleared.ok
    ? ok({
        progress: {
          ...progress,
          repository: progress.repository + 1,
          offset: 0,
        },
        done: false,
      })
    : cleared;
}

function idle(startedAt: number, active: boolean): Idle {
  return {
    phase: "idle",
    nextAt: startedAt + (active ? ACTIVE_INTERVAL_MS : SWEEP_MS),
  };
}

function finish(startedAt: number, active: boolean, missed: boolean): Move {
  return ok({
    progress: idle(startedAt, active),
    done: !missed,
    retainProgress: !missed,
    yield: missed,
  });
}

const RESOURCE_FAILURES = new Set([
  "not-found",
  "unauthorized",
  "invalid",
  "unreachable",
  "server-fault",
  "too-costly",
]);

/** Leave the failed resource unconfirmed while the rest of the sweep proceeds. */
function unavailable(
  ports: WorldJobPorts,
  context: UnitContext,
  target: string,
  code: string,
): boolean {
  if (!RESOURCE_FAILURES.has(code)) return false;
  ports.observability.event(context, {
    name: "hub.world.target-unreadable",
    at: ports.clock.now(),
    code,
    fields: { target },
  });
  return true;
}

/**
 * A pull's cursor advances after its successful write. A timeout redoes at
 * most that pull. The sweep reads every pull request the copy holds that is
 * open or merged: a merge is held only within the closed-work retention,
 * and its comments carry the follow-up markers a host reads within the
 * `background` bound; one closed without a merge is skipped
 * (`closedUnmerged`). The active re-validation reads open ones only.
 */
async function readRepositories(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  progress: Repositories,
  active: boolean,
): Promise<Move> {
  const name = progress.repositories[progress.repository];
  if (name === undefined)
    return active
      ? finish(progress.startedAt, true, progress.missed)
      : ok({
          progress: {
            phase: "teams",
            startedAt: progress.startedAt,
            team: 0,
            missed: progress.missed,
          },
          done: false,
        });
  const partition = repositoryPartition(name);
  return progress.after === null && !active
    ? discoverPulls(ports, reader, context, progress, partition)
    : readPull(ports, reader, context, progress, partition, active);
}

async function discoverPulls(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  progress: Repositories,
  partition: string,
): Promise<Move> {
  const pulled = await refreshWorld(
    ports,
    reader,
    context,
    partition,
    "repo",
    "repo",
    true,
  );
  if (!pulled.ok)
    return unavailable(ports, context, partition, pulled.failure.code)
      ? ok({ progress: { ...progress, after: "", missed: true }, done: false })
      : pulled;
  return pulled.value
    ? ok({ progress: { ...progress, after: "" }, done: false })
    : ok({ progress, done: false, yield: true });
}

/**
 * Whether a target the sweep lists is a pull request closed without a
 * merge: no host reads one (the open listing leaves it out, the follow-ups
 * read merges only), so it is not read again before trimming removes it.
 * It is told by its merge time, held as null: the merge listing writes a
 * merge's time, where its `merged` flag may still be the one read while it
 * was open, when the merge's webhook was lost.
 */
async function closedUnmerged(
  ports: WorldJobPorts,
  context: UnitContext,
  partition: string,
  target: { target: string; open: boolean },
): Promise<Outcome<boolean>> {
  if (target.open) return ok(false);
  const held = await ports.storage.run(context, partition, readWorldTargets, {
    targets: [target.target],
  });
  if (!held.ok) return held;
  return ok(held.value[0]?.facts.mergedAt?.value === null);
}

async function readPull(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  progress: Repositories,
  partition: string,
  active: boolean,
): Promise<Move> {
  const page = await ports.storage.run(context, partition, listTargets, {
    kind: "pull",
    after: progress.after ?? "",
    limit: 1,
    openOnly: active,
    activeSince: Math.max(1, progress.startedAt - ACTIVE_REPORT_MS),
    activeOnly: active,
  });
  if (!page.ok) return page;
  const target = page.value[0];
  if (target === undefined)
    return ok({
      progress: {
        ...progress,
        repository: progress.repository + 1,
        after: null,
      },
      done: false,
    });
  const skip = await closedUnmerged(ports, context, partition, target);
  if (!skip.ok) return skip;
  if (skip.value)
    return ok({ progress: { ...progress, after: target.target }, done: false });
  const read = await refreshWorld(
    ports,
    reader,
    context,
    partition,
    target.target,
    target.kind,
    !active,
    active,
  );
  if (!read.ok)
    return unavailable(
      ports,
      context,
      `${partition}/${target.target}`,
      read.failure.code,
    )
      ? ok({
          progress: { ...progress, after: target.target, missed: true },
          done: false,
        })
      : read;
  if (!read.value) return ok({ progress, done: false, yield: true });
  return ok({ progress: { ...progress, after: target.target }, done: false });
}

async function readTeam(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  progress: Teams,
  queues: readonly string[],
): Promise<Move> {
  const queue = queues[progress.team];
  if (queue === undefined)
    return finish(progress.startedAt, false, progress.missed);
  const page = await withWorldReadLease(
    ports,
    context,
    DIRECTORY_PARTITION,
    queueTarget(queue),
    (unit): Promise<Outcome<{ readonly done: boolean }>> =>
      stepWorldInventory(ports, reader, unit, queue, progress.startedAt),
  );
  if (!page.ok)
    return unavailable(ports, context, queue, page.failure.code)
      ? ok({
          progress: { ...progress, team: progress.team + 1, missed: true },
          done: false,
          yield: true,
        })
      : page;
  if (!page.value.taken || !page.value.value.done)
    return ok({ progress, done: false, yield: true });
  return ok({
    progress: { ...progress, team: progress.team + 1 },
    done: false,
    yield: true,
  });
}

/** Run or resume one bounded reconciliation chunk. Each completed target is checkpointed. */
export function reconciliationHandler(
  ports: WorldJobPorts,
  reader: WorldReader,
  options: ReconciliationOptions,
  active: boolean,
): JobHandler {
  return async (context, run) => {
    if (!options.github && (active || options.queues.length === 0))
      return ok(undefined);
    const held = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      readJob,
      { job: run.job },
    );
    if (!held.ok) return held;
    const checkpoint = held.value?.progress as Progress | null | undefined;
    const now = ports.clock.now();
    if (checkpoint?.phase === "idle" && now < checkpoint.nextAt)
      return ok(undefined);
    const limit = active ? ACTIVE_INTERVAL_MS : SWEEP_DEADLINE_MS;
    const allowance =
      checkpoint && checkpoint.phase !== "idle"
        ? checkpoint.startedAt + limit - now
        : CHUNK_MS;
    let steps = 0;
    let stale = false;
    const ran = await runJob<Progress, string>(
      ports,
      {
        job: run.job,
        partition: DIRECTORY_PARTITION,
        timeoutMs: allowance > 0 ? Math.min(CHUNK_MS, allowance) : CHUNK_MS,
        leaseMs: CHUNK_MS,
        stop: context.signal,
      },
      async (unit, progress) => {
        if (progress === null || progress.phase === "idle")
          return startWalk(ports, unit, options, active);
        if (ports.clock.now() >= progress.startedAt + limit) {
          stale = true;
          return ok({
            progress: idle(progress.startedAt, active),
            done: false,
            yield: true,
          });
        }
        const moved =
          progress.phase === "reports"
            ? await noteReports(ports, unit, progress)
            : progress.phase === "drive-snapshot"
              ? await projectDrives(ports, unit, progress)
              : progress.phase === "repositories"
                ? await readRepositories(ports, reader, unit, progress, active)
                : await readTeam(ports, reader, unit, progress, options.queues);
        if (!moved.ok || moved.value.done) return moved;
        if (moved.value.progress.phase === "idle") {
          stale = true;
          return moved;
        }
        steps += 1;
        return ok({
          ...moved.value,
          yield: moved.value.yield === true || steps >= CHUNK_SIZE,
        });
      },
    );
    if (!ran.ok) return ran;
    if (stale) return failed("stale", `${run.job} left targets unconfirmed`);
    return ok(undefined);
  };
}
