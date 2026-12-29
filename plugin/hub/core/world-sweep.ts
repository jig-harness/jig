import {
  Defect,
  failed,
  ok,
  type Failure,
  type Outcome,
} from "../../shared/outcome.ts";
import { listHosts } from "./host-operations.ts";
import { readJobProgress, runJob, type StepResult } from "./jobs.ts";
import { DIRECTORY_PARTITION, repositoryPartition } from "./partitions.ts";
import type { JobHandler } from "./scheduling.ts";
import type { UnitContext } from "./unit.ts";
import { stepWorldInventory } from "./world-inventory.ts";
import {
  LINEAR_TEAMS_TARGET,
  listTargets,
  queueTarget,
  readWorldTargets,
  rowsTarget,
} from "./world-operations.ts";
import { refreshLinearTeams, stepRowsInventory } from "./world-rows.ts";
import { readWithin, withWorldReadLease } from "./world-read-lease.ts";
import type { WorldReader } from "./world-reader.ts";
import {
  ACTIVE_REPORT_MS,
  refreshWorld,
  walkFinished,
  type WorldJobPorts,
} from "./world-refresh.ts";

import {
  batchReadFailure,
  failedToReleaseRead,
  noteContended,
  sweepReadResult,
  type ReadResult,
  type Retry,
} from "./world-sweep-retry.ts";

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

type Deferred = { readonly target: string; readonly retry: Retry | null };
type ReadLane = { readonly nextAt: number; readonly retry: Retry | null };
type Repository = ReadLane & {
  readonly kind: "repo";
  readonly name: string;
  /** Null until the inventory has been read. */
  readonly after: string | null;
  /** Busy or transiently refused pulls, retried after scanning fresh targets. */
  readonly deferred: readonly Deferred[];
};
type Queue = ReadLane & {
  readonly kind: "queue";
  readonly name: string;
  /** The team's issue inventory is done, and its queue rows are read now. */
  readonly rows?: true;
};
type LinearTeams = ReadLane & {
  readonly kind: "teams";
  readonly name: typeof LINEAR_TEAMS_TARGET;
};
type Lane = Repository | Queue | LinearTeams;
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
  return lane.kind === "queue" && lane.rows === true
    ? `rows:${lane.name}`
    : `${lane.kind}:${lane.name}`;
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
  return ok(
    [...new Set([...known.value, ...enrolled])].sort((a, b) =>
      a.localeCompare(b),
    ),
  );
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
            nextAt: 0,
            retry: null,
          }),
        ),
        ...[...new Set(options.queues)].map(
          (name): Queue => ({ kind: "queue", name, nextAt: 0, retry: null }),
        ),
        ...(options.queues.length > 0
          ? [
              {
                kind: "teams",
                name: LINEAR_TEAMS_TARGET,
                nextAt: 0,
                retry: null,
              } satisfies LinearTeams,
            ]
          : []),
      ],
      missed: [],
    },
    done: false,
  });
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
  request: Deferred & { readonly kind: "repo" | "pull" },
  startedAt: number,
): Promise<Outcome<ReadResult>> {
  return refreshWorld(
    ports,
    reader,
    context,
    partition,
    request.target,
    request.kind,
    true,
    false,
    readTimeout(ports, context, startedAt),
  ).then((read) =>
    sweepReadResult(
      ports,
      context,
      `${partition}/${request.target}`,
      read,
      startedAt + WALK_MS,
      request.retry,
    ),
  );
}

function waitForRetry(lane: Lane, retry: Retry): Turn {
  return { next: { ...lane, nextAt: retry.at, retry }, progressed: true };
}

/** Where a team's Linear lane goes after its current phase: its rows after its issues, done after its rows. */
function afterQueuePhase(lane: Queue): Queue | null {
  return lane.rows === true
    ? null
    : { ...lane, rows: true, nextAt: 0, retry: null };
}

/** Handle a leased Linear lane's outcome (queue inventory, rows inventory, or visible teams). */
async function runLinearLane<L extends Queue | LinearTeams, T>(
  ports: WorldJobPorts,
  context: UnitContext,
  lane: L,
  target: string,
  startedAt: number,
  work: (bounded: UnitContext) => Promise<Outcome<T>>,
  onDone: (value: T) => Lane | null,
  onMissed: Lane | null,
): Promise<Outcome<Turn>> {
  const page = await withWorldReadLease(
    ports,
    context,
    DIRECTORY_PARTITION,
    target,
    (unit) =>
      readWithin(ports, unit, readTimeout(ports, context, startedAt), work),
  );
  if (!page.ok) {
    if (
      page.failure.code === "lease-lost" &&
      !failedToReleaseRead(page.failure)
    )
      return ok({ next: lane, progressed: false });
    const read = sweepReadResult(
      ports,
      context,
      target,
      page,
      startedAt + WALK_MS,
      lane.retry,
    );
    if (!read.ok) return read;
    if (read.value.kind === "busy")
      return ok({ next: lane, progressed: false });
    return ok(
      read.value.kind === "retry"
        ? waitForRetry(lane, read.value.retry)
        : { next: onMissed, progressed: true, missed: true },
    );
  }
  if (!page.value.taken) return ok({ next: lane, progressed: false });
  return ok({ next: onDone(page.value.value), progressed: true });
}

function readQueue(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  lane: Queue,
  startedAt: number,
): Promise<Outcome<Turn>> {
  const target =
    lane.rows === true ? rowsTarget(lane.name) : queueTarget(lane.name);
  return runLinearLane(
    ports,
    context,
    lane,
    target,
    startedAt,
    (bounded) =>
      lane.rows === true
        ? stepRowsInventory(ports, reader, bounded, lane.name, startedAt)
        : stepWorldInventory(ports, reader, bounded, lane.name, startedAt),
    (value) =>
      value.done ? afterQueuePhase(lane) : { ...lane, nextAt: 0, retry: null },
    afterQueuePhase(lane),
  );
}

/** Read the teams the hub's Linear application sees, once a walk when any queue is configured. */
function readLinearTeams(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  lane: LinearTeams,
  startedAt: number,
): Promise<Outcome<Turn>> {
  return runLinearLane(
    ports,
    context,
    lane,
    LINEAR_TEAMS_TARGET,
    startedAt,
    (bounded) => refreshLinearTeams(ports, reader, bounded),
    () => null,
    null,
  );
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

function pickPullBatch(
  page: { tail: string | undefined; targets: string[] },
  deferred: readonly Deferred[],
  now: number,
): { batch: readonly Deferred[]; pending: Deferred[] } {
  if (page.tail !== undefined)
    return {
      batch: page.targets.map((target) => ({ target, retry: null })),
      pending: [...deferred],
    };
  const batch = deferred
    .filter(({ retry }) => retry === null || retry.at <= now)
    .slice(0, BATCH_SIZE);
  const selected = new Set(batch);
  return { batch, pending: deferred.filter((entry) => !selected.has(entry)) };
}

function pullBatchTurn(
  reads: ReadonlyArray<{ requested: Deferred; read: Outcome<ReadResult> }>,
  lane: Repository,
  pending: Deferred[],
  tail: string | undefined,
  skipped: boolean,
): Outcome<Turn> {
  const failure = batchReadFailure(
    reads.flatMap(({ requested, read }) =>
      read.ok ? [] : [{ target: requested.target, failure: read.failure }],
    ),
  );
  if (failure !== null) return { ok: false, failure };
  let advanced = skipped;
  let missed = false;
  for (const { requested, read } of reads) {
    if (!read.ok) continue;
    if (read.value.kind === "retry")
      pending.push({ ...requested, retry: read.value.retry });
    if (read.value.kind === "busy") pending.push(requested);
    advanced ||= read.value.kind !== "busy";
    missed ||= read.value.kind === "missed";
  }
  const done = tail === undefined && pending.length === 0;
  const nextAt =
    tail === undefined
      ? pending.reduce(
          (soon, { retry }) => Math.min(soon, retry?.at ?? 0),
          Number.MAX_SAFE_INTEGER,
        )
      : 0;
  return ok({
    next: done
      ? null
      : { ...lane, after: tail ?? lane.after, deferred: pending, nextAt },
    progressed: done || advanced,
    missed,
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
  const { batch, pending } = pickPullBatch(
    page.value,
    lane.deferred,
    ports.clock.now(),
  );
  const reads = await Promise.all(
    batch.map(async (requested) => ({
      requested,
      read: await readTarget(
        ports,
        reader,
        context,
        partition,
        { ...requested, kind: "pull" },
        startedAt,
      ),
    })),
  );
  return pullBatchTurn(
    reads,
    lane,
    pending,
    page.value.tail,
    page.value.skipped,
  );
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
    { target: "repo", kind: "repo", retry: lane.retry },
    startedAt,
  );
  if (!read.ok) return read;
  if (read.value.kind === "retry")
    return ok(waitForRetry(lane, read.value.retry));
  return ok(
    read.value.kind === "busy"
      ? { next: lane, progressed: false }
      : {
          next: { ...lane, after: "", nextAt: 0, retry: null },
          progressed: true,
          missed: read.value.kind === "missed",
        },
  );
}

function idle(startedAt: number): Idle {
  return { phase: "idle", nextAt: startedAt + SWEEP_MS };
}

type Chunk = {
  touches: number;
  blocked: number;
  outcome: Outcome<void>;
};

/**
 * End the walk: the job finishes and waits for the next hour whatever it
 * confirmed, and the run still reports the lanes it left unconfirmed.
 */
function finishWalk(
  job: string,
  walk: Walk,
  chunk: Chunk,
): StepResult<Progress> {
  const missed = [
    ...new Set([...walk.missed, ...walk.pending.map(laneName)]),
  ].sort((a, b) => a.localeCompare(b));
  if (missed.length > 0)
    chunk.outcome = failed(
      "stale",
      `${job} left targets unconfirmed in ${missed.join(", ")}`,
    );
  return { progress: idle(walk.startedAt), done: true, retainProgress: true };
}

/**
 * Save the checkpoint and let a later chunk continue the walk. A chunk that
 * cannot advance waits for a read lease it met to expire, which is the
 * expected transient condition the sweep retries; only the walk's own end
 * reports the targets it still could not confirm.
 */
function pauseWalk(walk: Walk): StepResult<Progress> {
  return { progress: walk, done: false, yield: true };
}

function contended(ports: WorldJobPorts, failure: Failure): boolean {
  if (failure.code === "busy") return !failedToReleaseRead(failure);
  // `readWithin` turns a store throw into a Defect outcome before it reaches
  // this boundary. Recover the storage classification from that cause so a
  // locked read yields the checkpoint just like a returned busy failure.
  return (
    failure.code === "defect" &&
    failure.cause instanceof Defect &&
    ports.storage.thrownClass?.(failure.cause.cause) === "busy"
  );
}

/**
 * Run one turn of the walk. A locked store is contention, not a failure of
 * the walk: the chunk keeps the checkpoint the last turn saved, releases the
 * job lease and lets a later chunk take the turn again.
 */
async function turnOrPause(
  ports: WorldJobPorts,
  context: UnitContext,
  walk: Walk,
  turn: () => Promise<Outcome<StepResult<Progress>>>,
): Promise<Outcome<StepResult<Progress>>> {
  let stepped: Outcome<StepResult<Progress>>;
  try {
    stepped = await turn();
  } catch (thrown) {
    if (
      thrown instanceof Defect ||
      ports.storage.thrownClass?.(thrown) !== "busy"
    )
      throw thrown;
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    stepped = failed("busy", message, thrown);
  }
  if (stepped.ok || !contended(ports, stepped.failure)) return stepped;
  noteContended(ports, context, "walk", stepped.failure);
  return ok(pauseWalk(walk));
}

function advanceWalk(
  walk: Walk,
  lane: Lane,
  rest: readonly Lane[],
  turn: Turn,
  chunk: Chunk,
): Walk {
  chunk.touches += 1;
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

function shouldYield(
  walk: Walk,
  chunk: Chunk,
  outOfTime: boolean,
  now: number,
): boolean {
  const ready = walk.pending.filter((lane) => lane.nextAt <= now).length;
  return (
    ready > 0 &&
    (chunk.blocked >= ready || chunk.touches >= TURNS_PER_CHUNK || outOfTime)
  );
}

function waitingForReset(walk: Progress | null, now: number): boolean {
  return (
    walk?.phase === "sweep" &&
    walk.pending.length > 0 &&
    now < walk.startedAt + WALK_MS &&
    walk.pending.every((lane) => lane.nextAt > now)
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
    if (waitingForReset(checkpoint, ports.clock.now())) return ok(undefined);
    const chunk: Chunk = {
      touches: 0,
      blocked: 0,
      outcome: ok(undefined),
    };
    const resume: { walk: Progress | null } = { walk: null };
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
          const willYield = sliceReached(ports, unit);
          if (willYield && !started.value.done)
            resume.walk = started.value.progress;
          return ok({ ...started.value, yield: willYield });
        }
        const now = ports.clock.now();
        if (walk.pending.length === 0 || now >= walk.startedAt + WALK_MS) {
          walkFinished(ports, unit, run.job, walk.startedAt);
          return ok(finishWalk(run.job, walk, chunk));
        }
        const lane = walk.pending.find((entry) => entry.nextAt <= now);
        if (lane === undefined) {
          resume.walk = walk;
          return ok({ progress: walk, done: false, yield: true });
        }
        if (sliceReached(ports, unit)) {
          resume.walk = walk;
          return ok(pauseWalk(walk));
        }
        return turnOrPause(ports, unit, walk, async () => {
          const result = await (lane.kind === "repo"
            ? readRepository(ports, reader, unit, lane, walk.startedAt)
            : lane.kind === "queue"
              ? readQueue(ports, reader, unit, lane, walk.startedAt)
              : readLinearTeams(ports, reader, unit, lane, walk.startedAt));
          if (!result.ok) return result;
          const remaining = walk.pending.filter((entry) => entry !== lane);
          const progress = advanceWalk(
            walk,
            lane,
            remaining,
            result.value,
            chunk,
          );
          const paused = shouldYield(
            progress,
            chunk,
            sliceReached(ports, unit),
            ports.clock.now(),
          );
          if (paused) resume.walk = progress;
          return ok(paused ? pauseWalk(progress) : { progress, done: false });
        });
      },
    );
    if (ran.ok && resume.walk !== null) {
      const heldWalk = resume.walk;
      if (heldWalk.phase === "sweep" && heldWalk.pending.length > 0) {
        const now = ports.clock.now();
        const soonest = Math.min(
          ...heldWalk.pending.map((entry) => entry.nextAt),
        );
        const delayMs = soonest > now ? Math.max(2_000, soonest - now) : 2_000;
        void ports.scheduling?.wakeAfter?.(context, run.job, delayMs);
      }
    }
    return ran.ok ? chunk.outcome : ran;
  };
}
