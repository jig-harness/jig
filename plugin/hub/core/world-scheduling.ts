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
  listTargets,
  noteDriveReports,
  readDriveReports,
} from "./world-operations.ts";
import { finishWorldInventory } from "./world-read-write.ts";
import type { WorldReader } from "./world-reader.ts";
import {
  ACTIVE_INTERVAL_MS,
  ACTIVE_REPORT_MS,
  drift,
  keepRead,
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
type Reports = Walk & {
  readonly phase: "reports";
  readonly hosts: readonly Host[];
  readonly host: number;
  readonly cursor: { readonly at: number; readonly row: number } | null;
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
  readonly cursor: string | null;
  readonly pageStartedAt: number;
  readonly missed: boolean;
};
type Progress = Idle | Reports | Repositories | Teams;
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
        ].sort()
      : [],
  };
  return ok({
    progress:
      active && options.github
        ? { ...walk, phase: "reports", hosts: live, host: 0, cursor: null }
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
    return ok({ progress: nextRepositories(progress), done: false });
  const page = await ports.storage.run(
    context,
    hostPartition(host.host),
    readDriveReports,
    {
      since: Math.max(0, progress.startedAt - ACTIVE_REPORT_MS),
      after: progress.cursor,
      limit: CHUNK_SIZE,
    },
  );
  if (!page.ok) return page;
  for (const drive of page.value.drives) {
    if (!host.repositories.includes(drive.repository)) continue;
    const noted = await ports.storage.run(
      context,
      repositoryPartition(drive.repository),
      noteDriveReports,
      { targets: [`pull:${drive.pull}`], at: drive.at },
    );
    if (!noted.ok) return noted;
  }
  return ok({
    progress: {
      ...progress,
      host: progress.host + (page.value.next === null ? 1 : 0),
      cursor: page.value.next,
    },
    done: false,
  });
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

/** A pull's cursor advances after its successful write. A timeout redoes at most that pull. */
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
            cursor: null,
            pageStartedAt: ports.clock.now(),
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
    openOnly: true,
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
  const read = await refreshWorld(
    ports,
    reader,
    context,
    partition,
    target.target,
    target.kind,
    !active,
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
  const at = ports.clock.now();
  const page = await reader.inventory(context, queue, progress.cursor);
  if (!page.ok)
    return unavailable(ports, context, queue, page.failure.code)
      ? ok({
          progress: {
            ...progress,
            team: progress.team + 1,
            cursor: null,
            pageStartedAt: ports.clock.now(),
            missed: true,
          },
          done: false,
          yield: true,
        })
      : page;
  const saved = await keepRead(
    ports,
    context,
    DIRECTORY_PARTITION,
    page.value.writes,
    at,
    true,
  );
  if (!saved.ok) return saved;
  if (page.value.next !== null)
    return ok({
      progress: { ...progress, cursor: page.value.next },
      done: false,
      yield: true,
    });
  const removed = await finishWorldInventory(
    ports,
    context,
    queue,
    progress.pageStartedAt,
  );
  if (!removed.ok) return removed;
  drift(ports, context, DIRECTORY_PARTITION, removed.value.removed.length);
  return ok({
    progress: {
      ...progress,
      team: progress.team + 1,
      cursor: null,
      pageStartedAt: ports.clock.now(),
    },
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
