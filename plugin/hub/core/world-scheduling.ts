import {
  failedToReleaseRead,
  noteUnreadable,
  targetUnavailable,
} from "./world-sweep-retry.ts";
import {
  failed,
  ok,
  type Failure,
  type Outcome,
} from "../../shared/outcome.ts";
import { listHosts } from "./host-operations.ts";
import { MARKED_JOB } from "./world-marked.ts";
import { readJobProgress, runJob, type StepResult } from "./jobs.ts";
import {
  sweepHandler,
  SWEEP_MS,
  type ReconciliationOptions,
} from "./world-sweep.ts";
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
  readDriveReports,
} from "./world-operations.ts";
import type { WorldReader } from "./world-reader.ts";
import {
  ACTIVE_INTERVAL_MS,
  ACTIVE_REPORT_MS,
  refreshWorld,
  walkFinished,
  type WorldJobPorts,
} from "./world-refresh.ts";

export const ACTIVE_JOB = "world:active";
export const SWEEP_JOB = "world:sweep";
export { SWEEP_MS, type ReconciliationOptions };
const CHUNK_MS = 30_000;
const CHUNK_SIZE = 50;
// A target read gets this long, and starts only while the chunk still has
// that and the time to release the read lease and save the checkpoint.
const READ_MS = 20_000;
const SETTLE_MS = 3_000;
/** Safety-net idle cadence matching the M11 1-minute heartbeat; active chunks wake immediately via `wakeAfter`. */
const IDLE_POLL_MS = 60_000;
const CHUNK_RESUME_MS = 2_000;

export async function scheduleWorldJobs(
  ports: Pick<HubPorts, "scheduling">,
  context: UnitContext,
  names: readonly string[],
): Promise<Outcome<void>> {
  for (const job of [ACTIVE_JOB, SWEEP_JOB, MARKED_JOB]) {
    if (!names.includes(job)) continue;
    const scheduled = await ports.scheduling.schedule(context, job, {
      everyMs: IDLE_POLL_MS,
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
type Progress = Idle | Reports | DriveSnapshot | Repositories;
type Move = Outcome<StepResult<Progress>>;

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
  const known = options.repositories(context);
  if (!known.ok) return known;
  const walk = {
    startedAt: at,
    missed: false,
    repositories: [
      ...new Set([
        ...known.value,
        ...live.flatMap((host) => host.repositories),
      ]),
    ].sort((left, right) => left.localeCompare(right)),
  };
  return ok({
    progress: {
      ...walk,
      phase: "reports",
      hosts: live,
      host: 0,
      cursor: null,
      drives: {},
    },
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

function idle(startedAt: number): Idle {
  return {
    phase: "idle",
    nextAt: startedAt + ACTIVE_INTERVAL_MS,
  };
}

/** End the walk; the handler reports the targets it could not confirm. */
function finish(startedAt: number): Move {
  return ok({ progress: idle(startedAt), done: true, retainProgress: true });
}

/**
 * A target read that ran out of its own time is left for the next walk. A
 * read that could not release its lease still fails the run, since it
 * leaves the target leased and no other report carries that.
 */
function unconfirmed(
  ports: WorldJobPorts,
  context: UnitContext,
  label: string,
  failure: Failure,
): boolean {
  if (failedToReleaseRead(failure)) return false;
  if (failure.code !== "deadline-passed")
    return targetUnavailable(ports, context, label, failure.code);
  noteUnreadable(ports, context, label, failure.code);
  return true;
}

async function readRepositories(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  progress: Repositories,
): Promise<Move> {
  const name = progress.repositories[progress.repository];
  if (name === undefined) return finish(progress.startedAt);
  const budget = context.deadlineAt - ports.clock.now() - SETTLE_MS;
  if (budget < READ_MS) return ok({ progress, done: false, yield: true });
  const partition = repositoryPartition(name);
  const page = await ports.storage.run(context, partition, listTargets, {
    kind: "pull",
    after: progress.after ?? "",
    limit: 1,
    openOnly: true,
    activeSince: Math.max(1, progress.startedAt - ACTIVE_REPORT_MS),
    activeOnly: true,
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
  // Listing and taking the read lease also consume the chunk. Do not start a
  // bounded read unless its settlement window still fits after both.
  if (context.deadlineAt - ports.clock.now() - SETTLE_MS < READ_MS)
    return ok({ progress, done: false, yield: true });
  const read = await refreshWorld(
    ports,
    reader,
    context,
    partition,
    target.target,
    target.kind,
    false,
    true,
    READ_MS,
  );
  if (!read.ok)
    return unconfirmed(
      ports,
      context,
      `${partition}/${target.target}`,
      read.failure,
    )
      ? ok({
          progress: { ...progress, after: target.target, missed: true },
          done: false,
        })
      : read;
  if (!read.value) return ok({ progress, done: false, yield: true });
  return ok({ progress: { ...progress, after: target.target }, done: false });
}

/** Run or resume one bounded reconciliation chunk. Each completed target is checkpointed. */
export function reconciliationHandler(
  ports: WorldJobPorts,
  reader: WorldReader,
  options: ReconciliationOptions,
  active: boolean,
): JobHandler {
  if (!active) return sweepHandler(ports, reader, options);
  return async (context, run) => {
    if (!options.github) return ok(undefined);
    const held = await readJobProgress<Progress>(
      ports,
      context,
      DIRECTORY_PARTITION,
      run.job,
    );
    if (!held.ok) return held;
    const checkpoint = held.value;
    const now = ports.clock.now();
    if (checkpoint?.phase === "idle" && now < checkpoint.nextAt)
      return ok(undefined);
    const limit = ACTIVE_INTERVAL_MS;
    const allowance =
      checkpoint && checkpoint.phase !== "idle"
        ? checkpoint.startedAt + limit - now
        : CHUNK_MS;
    let steps = 0;
    let stale = false;
    let yielded = false;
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
          return startWalk(ports, unit, options);
        if (ports.clock.now() >= progress.startedAt + limit) {
          stale = true;
          walkFinished(ports, unit, run.job, progress.startedAt);
          return finish(progress.startedAt);
        }
        const moved =
          progress.phase === "reports"
            ? await noteReports(ports, unit, progress)
            : progress.phase === "drive-snapshot"
              ? await projectDrives(ports, unit, progress)
              : await readRepositories(ports, reader, unit, progress);
        if (!moved.ok) return moved;
        if (moved.value.done) {
          stale ||= progress.missed;
          walkFinished(ports, unit, run.job, progress.startedAt);
          return moved;
        }
        steps += 1;
        const shouldYield = moved.value.yield === true || steps >= CHUNK_SIZE;
        if (shouldYield) yielded = true;
        return ok({
          ...moved.value,
          yield: shouldYield,
        });
      },
    );
    if (!ran.ok) return ran;
    if (yielded)
      void ports.scheduling?.wakeAfter?.(context, run.job, CHUNK_RESUME_MS);
    if (stale) return failed("stale", `${run.job} left targets unconfirmed`);
    return ok(undefined);
  };
}
