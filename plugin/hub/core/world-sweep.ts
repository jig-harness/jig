import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { listHosts } from "./host-operations.ts";
import { readJobProgress, runJob, type StepResult } from "./jobs.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "./partitions.ts";
import type { JobHandler } from "./scheduling.ts";
import type { UnitContext } from "./unit.ts";
import { stepWorldInventory } from "./world-inventory.ts";
import {
  listTargets,
  queueTarget,
  readWorldTargets,
} from "./world-operations.ts";
import { readWithin, withWorldReadLease } from "./world-read-lease.ts";
import type { WorldReader } from "./world-reader.ts";
import {
  ACTIVE_REPORT_MS,
  refreshWorld,
  type WorldJobPorts,
} from "./world-refresh.ts";

export const SWEEP_MS = 60 * 60_000;
const WALK_MS = 15 * 60_000;
const CHUNK_MS = 30_000;
// Stop admitting work early enough for one slow read and the checkpoint.
const START_MS = 8_000;
const READ_MS = 20_000;
const CHECKPOINT_MS = CHUNK_MS - START_MS - READ_MS;
const BATCH_SIZE = 4;
const TURNS_PER_CHUNK = 50;

export interface ReconciliationOptions {
  readonly github: boolean;
  readonly queues: readonly string[];
  /** Repository partitions already known from the world view or webhook intake. */
  readonly repositories: (context: UnitContext) => Outcome<readonly string[]>;
}

type Repository = {
  readonly kind: "repo";
  readonly name: string;
  /** Null until the inventory has been read. */
  readonly after: string | null;
  /** Targets claimed by another reader during the scan, retried at its end. */
  readonly deferred: readonly string[];
};
type Queue = { readonly kind: "queue"; readonly name: string };
type Lane = Repository | Queue;
type Walk = {
  readonly phase: "sweep";
  readonly startedAt: number;
  readonly pending: readonly Lane[];
  readonly missed: readonly string[];
};
type Idle = { readonly phase: "idle"; readonly nextAt: number };
type Progress = Walk | Idle;

type Turn = {
  readonly next: Lane | null;
  readonly progressed: boolean;
  readonly missed?: boolean;
};

function laneName(lane: Lane): string {
  return `${lane.kind}:${lane.name}`;
}

async function sweepRepositories(
  ports: WorldJobPorts,
  context: UnitContext,
  options: ReconciliationOptions,
  at: number,
): Promise<Outcome<readonly string[]>> {
  if (!options.github) return ok([]);
  const hosts = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    listHosts,
    null,
  );
  if (!hosts.ok) return hosts;
  const known = options.repositories(context);
  if (!known.ok) return known;
  const enrolled = hosts.value
    .filter((host) => host.revokedAt === null && host.expiresAt > at)
    .flatMap((host) => host.scope.repositories);
  return ok([...new Set([...known.value, ...enrolled])].sort());
}

async function startWalk(
  ports: WorldJobPorts,
  context: UnitContext,
  options: ReconciliationOptions,
): Promise<Outcome<StepResult<Progress>>> {
  const at = ports.clock.now();
  const repositories = await sweepRepositories(ports, context, options, at);
  if (!repositories.ok) return repositories;
  return ok({
    progress: {
      phase: "sweep",
      startedAt: at,
      pending: [
        ...repositories.value.map(
          (name): Repository => ({
            kind: "repo",
            name,
            after: null,
            deferred: [],
          }),
        ),
        ...[...new Set(options.queues)].map(
          (name): Queue => ({ kind: "queue", name }),
        ),
      ],
      missed: [],
    },
    done: false,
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

/** Report a target that cannot be confirmed while the other targets proceed. */
export function targetUnavailable(
  ports: WorldJobPorts,
  context: UnitContext,
  target: string,
  code: string,
  sweep = false,
): boolean {
  if (
    !RESOURCE_FAILURES.has(code) &&
    !(sweep && (code === "deadline-passed" || code === "rate-limited"))
  )
    return false;
  ports.observability.event(context, {
    name: "hub.world.target-unreadable",
    at: ports.clock.now(),
    code,
    fields: { target },
  });
  return true;
}

type ReadResult = "done" | "busy" | "missed";

function readResult(
  ports: WorldJobPorts,
  context: UnitContext,
  label: string,
  read: Outcome<boolean>,
): Outcome<ReadResult> {
  if (read.ok) return ok(read.value ? "done" : "busy");
  return targetUnavailable(ports, context, label, read.failure.code, true)
    ? ok("missed")
    : read;
}

function readTimeout(
  ports: WorldJobPorts,
  context: UnitContext,
  startedAt: number,
): number {
  const now = ports.clock.now();
  return Math.min(
    READ_MS,
    startedAt + WALK_MS - now,
    context.deadlineAt - now - CHECKPOINT_MS,
  );
}

function readTarget(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  partition: string,
  target: string,
  kind: "repo" | "pull",
  startedAt: number,
): Promise<Outcome<ReadResult>> {
  return refreshWorld(
    ports,
    reader,
    context,
    partition,
    target,
    kind,
    true,
    false,
    readTimeout(ports, context, startedAt),
  ).then((read) => readResult(ports, context, `${partition}/${target}`, read));
}

async function readQueue(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  lane: Queue,
  startedAt: number,
): Promise<Outcome<Turn>> {
  const target = queueTarget(lane.name);
  const page = await withWorldReadLease(
    ports,
    context,
    DIRECTORY_PARTITION,
    target,
    (unit) =>
      readWithin(
        ports,
        unit,
        readTimeout(ports, context, startedAt),
        (bounded) =>
          stepWorldInventory(ports, reader, bounded, lane.name, startedAt),
      ),
  );
  if (!page.ok) {
    if (page.failure.code === "lease-lost")
      return ok({ next: lane, progressed: false });
    return targetUnavailable(ports, context, target, page.failure.code, true)
      ? ok({ next: null, progressed: true, missed: true })
      : page;
  }
  return page.value.taken
    ? ok({
        next: page.value.value.done ? null : lane,
        progressed: true,
      })
    : ok({ next: lane, progressed: false });
}

/** List a page of pulls that contribute data a host can read. */
async function listPulls(
  ports: WorldJobPorts,
  context: UnitContext,
  partition: string,
  after: string,
  startedAt: number,
) {
  const page = await ports.storage.run(context, partition, listTargets, {
    kind: "pull",
    after,
    limit: BATCH_SIZE,
    openOnly: false,
    activeSince: Math.max(1, startedAt - ACTIVE_REPORT_MS),
    activeOnly: false,
  });
  if (!page.ok) return page;
  // Closed without a merge does not contribute copy data any reader uses.
  const closed = page.value
    .filter(({ open }) => !open)
    .map(({ target }) => target);
  const held =
    closed.length === 0
      ? ok([])
      : await ports.storage.run(context, partition, readWorldTargets, {
          targets: closed,
        });
  if (!held.ok) return held;
  const unmerged = new Set(
    held.value
      .filter((row) => row.facts.mergedAt?.value === null)
      .map(({ target }) => target),
  );
  return ok({
    tail: page.value.at(-1)?.target,
    targets: page.value
      .map(({ target }) => target)
      .filter((target) => !unmerged.has(target)),
    skipped: unmerged.size > 0,
  });
}

/** Read one bounded batch from a repo, without re-reading a leased target's neighbors. */
async function readPullBatch(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  lane: Repository,
  partition: string,
  after: string,
  startedAt: number,
): Promise<Outcome<Turn>> {
  const page = await listPulls(ports, context, partition, after, startedAt);
  if (!page.ok) return page;
  const { tail, skipped } = page.value;
  const targets =
    tail === undefined
      ? lane.deferred.slice(0, BATCH_SIZE)
      : page.value.targets;
  const deferred =
    tail === undefined
      ? lane.deferred.slice(targets.length)
      : [...lane.deferred];
  const batch = await Promise.all(
    targets.map(async (target) => ({
      target,
      read: await readTarget(
        ports,
        reader,
        context,
        partition,
        target,
        "pull",
        startedAt,
      ),
    })),
  );
  let advanced = skipped;
  let missed = false;
  for (const { target, read } of batch) {
    if (!read.ok) return read;
    if (read.value === "busy") deferred.push(target);
    else advanced = true;
    missed ||= read.value === "missed";
  }
  const done = tail === undefined && deferred.length === 0;
  return ok({
    next: done ? null : { ...lane, after: tail ?? after, deferred },
    progressed: done || advanced,
    missed,
  });
}

async function readRepository(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  lane: Repository,
  startedAt: number,
): Promise<Outcome<Turn>> {
  const partition = repositoryPartition(lane.name);
  if (lane.after !== null)
    return readPullBatch(
      ports,
      reader,
      context,
      lane,
      partition,
      lane.after,
      startedAt,
    );
  const read = await readTarget(
    ports,
    reader,
    context,
    partition,
    "repo",
    "repo",
    startedAt,
  );
  if (!read.ok) return read;
  return ok(
    read.value === "busy"
      ? { next: lane, progressed: false }
      : {
          next: { ...lane, after: "" },
          progressed: true,
          missed: read.value === "missed",
        },
  );
}

function idle(startedAt: number): Idle {
  return { phase: "idle", nextAt: startedAt + SWEEP_MS };
}

type Chunk = {
  touches: number;
  blocked: number;
  progressed: boolean;
  outcome: Outcome<void>;
};

function finishWalk(
  job: string,
  walk: Walk,
  chunk: Chunk,
): StepResult<Progress> {
  const missed = [
    ...new Set([...walk.missed, ...walk.pending.map(laneName)]),
  ].sort();
  const progress = idle(walk.startedAt);
  if (missed.length === 0)
    return { progress, done: true, retainProgress: true };
  chunk.outcome = failed(
    "stale",
    `${job} left targets unconfirmed in ${missed.join(", ")}`,
  );
  return { progress, done: false, yield: true };
}

function pauseWalk(
  job: string,
  walk: Walk,
  chunk: Chunk,
): StepResult<Progress> {
  if (!chunk.progressed)
    chunk.outcome = failed(
      "unavailable",
      `${job} could not advance ${walk.pending.map(laneName).join(", ")}`,
    );
  return { progress: walk, done: false, yield: true };
}

function advanceWalk(
  walk: Walk,
  lane: Lane,
  rest: readonly Lane[],
  turn: Turn,
  chunk: Chunk,
): Walk {
  chunk.touches += 1;
  chunk.progressed ||= turn.progressed;
  chunk.blocked = turn.progressed ? 0 : chunk.blocked + 1;
  const pending = turn.next === null ? rest : [...rest, turn.next];
  const label = laneName(lane);
  const missed =
    turn.missed && !walk.missed.includes(label)
      ? [...walk.missed, label]
      : walk.missed;
  return { ...walk, pending, missed };
}

function sliceReached(ports: WorldJobPorts, context: UnitContext): boolean {
  return ports.clock.now() >= context.deadlineAt - CHUNK_MS + START_MS;
}

function shouldYield(walk: Walk, chunk: Chunk, outOfTime: boolean): boolean {
  return (
    walk.pending.length > 0 &&
    (chunk.blocked >= walk.pending.length ||
      chunk.touches >= TURNS_PER_CHUNK ||
      outOfTime)
  );
}

/** Reconcile each lane in rotation so one large repository cannot monopolize the walk. */
export function sweepHandler(
  ports: WorldJobPorts,
  reader: WorldReader,
  options: ReconciliationOptions,
): JobHandler {
  return async (context, run) => {
    if (!options.github && options.queues.length === 0) return ok(undefined);
    const held = await readJobProgress<Progress>(
      ports,
      context,
      DIRECTORY_PARTITION,
      run.job,
    );
    if (!held.ok) return held;
    const checkpoint = held.value;
    if (checkpoint?.phase === "idle" && ports.clock.now() < checkpoint.nextAt)
      return ok(undefined);
    const chunk: Chunk = {
      touches: 0,
      blocked: 0,
      progressed: false,
      outcome: ok(undefined),
    };
    const ran = await runJob<Progress, string>(
      ports,
      {
        job: run.job,
        partition: DIRECTORY_PARTITION,
        timeoutMs: CHUNK_MS,
        leaseMs: CHUNK_MS,
        stop: context.signal,
      },
      async (unit, walk) => {
        if (walk?.phase === "idle" && ports.clock.now() < walk.nextAt)
          return ok({ progress: walk, done: false, yield: true });
        // A pre-upgrade sequential checkpoint has no per-repository cursor.
        if (walk?.phase !== "sweep") {
          const started = await startWalk(ports, unit, options);
          if (!started.ok) return started;
          chunk.progressed = true;
          return ok({ ...started.value, yield: sliceReached(ports, unit) });
        }
        const [lane, ...rest] = walk.pending;
        if (lane === undefined || ports.clock.now() >= walk.startedAt + WALK_MS)
          return ok(finishWalk(run.job, walk, chunk));
        if (sliceReached(ports, unit))
          return ok(pauseWalk(run.job, walk, chunk));
        const result = await (lane.kind === "repo"
          ? readRepository(ports, reader, unit, lane, walk.startedAt)
          : readQueue(ports, reader, unit, lane, walk.startedAt));
        if (!result.ok) return result;
        const progress = advanceWalk(walk, lane, rest, result.value, chunk);
        return ok(
          shouldYield(progress, chunk, sliceReached(ports, unit))
            ? pauseWalk(run.job, progress, chunk)
            : { progress, done: false },
        );
      },
    );
    return ran.ok ? chunk.outcome : ran;
  };
}
