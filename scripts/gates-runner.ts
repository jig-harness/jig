// Concurrent stage execution for scripts/gates.ts.
//
// Keeps every stage's outcome in its exact declaration order while overlapping
// independent subprocess commands (`lint`, `format:check`, `typecheck`, `pins`,
// `deadcode`, `audit`, `quality`, `build`), async-heavy repository checks
// (`check-generated-files`), and synchronous repository checks sharing one
// memoized `repoFiles()` snapshot. Test stages always run alone with inherited
// stdio so live output streams cleanly without CPU contention.
import { realpathSync } from "node:fs";
import { availableParallelism } from "node:os";
import { timeoutSec } from "../lib/bounded-shell.ts";
import { withRepoFilesCache } from "../lib/files.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { readBounded, settleRooted, spawnRooted } from "../lib/tree-root.ts";
import { PREPARED_ENV } from "./generate-protocol.ts";
import { withImportGraphCache } from "./import-graph.ts";

export interface StageContext {
  /** Acquire a slot from the runner's shared concurrency budget. */
  withSlot: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Maximum concurrent workers this run allows across commands and checks. */
  concurrency: number;
  /** The environment the runner spawns this batch's commands with. */
  env: Record<string, string | undefined>;
}

export type RunnableStage = { name: string } & (
  | { command: string[]; env?: Record<string, string | undefined> }
  | {
      check: (root: string) => number | Promise<number>;
      asyncHeavy?: false;
    }
  | {
      check: (root: string, ctx?: StageContext) => number | Promise<number>;
      asyncHeavy: true;
    }
);

export interface StageOutcome {
  name: string;
  status: number;
}

export interface RunStagesOptions {
  /** Override the concurrency cap (still bounded by available cores). */
  maxConcurrency?: number | undefined;
}

const ASYNC_HEAVY_CHECKS = new Set([
  "bun scripts/check-generated-files.ts",
  "bun scripts/check-plugin.ts",
]);

/** A concurrency override that is not finite or is less than 1. */
class ConcurrencyOverrideError extends RangeError {}

/**
 * Shared concurrency cap across command stages, async check workers, and
 * synchronous checks: never exceeds the machine's available cores.
 */
export function runnerConcurrency(
  cores = availableParallelism(),
  override?: number,
): number {
  const safeCores = Math.max(1, Math.floor(cores));
  if (override !== undefined && (!Number.isFinite(override) || override < 1))
    throw new ConcurrencyOverrideError(
      `maxConcurrency must be a finite number at least 1, not ${override}`,
    );
  const cap = override === undefined ? Math.min(4, safeCores) : override;
  return Math.max(1, Math.min(Math.floor(cap), safeCores));
}

/** FIFO counting semaphore keeping active leaf workers within `limit`. */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

function isTestStage(stage: RunnableStage): boolean {
  if (!("command" in stage)) return false;
  const [first, second] = stage.command;
  return (first === "run" && second === "test") || first === "scripts/test.ts";
}

/** The protocol's generate stage, which prepares files the scanners read. */
function isPrepareStage(stage: RunnableStage): boolean {
  return stage.name === "bun run --cwd packages/protocol generate";
}

interface BufferedResult {
  status: number;
  stdout: string;
  stderr: string;
}

function stageFailureReason(
  name: string,
  rootGone: boolean,
  cleanupError: string | undefined,
  timedOut: boolean,
  complete: boolean,
  reported: boolean,
): string | undefined {
  if (!rootGone) return `${name} kept running after it was ended`;
  if (cleanupError)
    return `${name} process tree cleanup failed: ${cleanupError}`;
  if (timedOut) return `${name} timed out`;
  if (!complete) return `${name} ended before its output was read`;
  if (!reported) return `${name} ended without a status`;
  return undefined;
}

async function spawnCommandStage(
  stage: Extract<RunnableStage, { command: string[] }>,
  root: string,
  buffered: boolean,
  extraEnv?: Record<string, string>,
): Promise<BufferedResult> {
  const baseEnv = stage.env ?? process.env;
  const env = extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv;
  // A buffered stage's output is read after it ends, so `spawnRooted` owns
  // its tree through the read: it ends the tree, validates the deadline
  // before the stage starts, and forwards this process's cancellation to it.
  // A descendant that detached itself can still hold the pipe, so the read
  // is bounded and says whether it was read to its end.
  const tree = spawnRooted([process.execPath, ...stage.command], {
    cwd: root,
    env,
    stdout: buffered ? "pipe" : "inherit",
    stderr: buffered ? "pipe" : "inherit",
    timeoutSec: timeoutSec(),
  });
  // Start reading from spawn to avoid pipe backpressure, and start the drain
  // grace only after bounded cleanup has had its chance to close the pipes.
  const settled = settleRooted(tree);
  // `buffered` is what chose the pipes; the union of the two spawns' types
  // does not carry that into `child`.
  const piped = tree.child as Bun.Subprocess<"ignore", "pipe", "pipe">;
  const output = buffered
    ? Promise.all([
        readBounded(piped.stdout, settled),
        readBounded(piped.stderr, settled),
      ])
    : Promise.resolve([
        { text: "", complete: true },
        { text: "", complete: true },
      ] as const);
  const [{ end, rootGone, cleanupError, timedOut }, [stdout, stderr]] =
    await Promise.all([settled, output]);
  tree.release();
  // Tree cleanup failure is reported separately from shim exit so a failed
  // whole-tree termination cannot pass even if the root shim exited.
  const reason = stageFailureReason(
    stage.name,
    rootGone,
    cleanupError,
    timedOut,
    stdout.complete && stderr.complete,
    end.reported,
  );
  if (reason !== undefined)
    return {
      status: couldNotCheck(stage.name, reason),
      stdout: stdout.text,
      stderr: stderr.text,
    };
  return { status: end.code, stdout: stdout.text, stderr: stderr.text };
}

async function runSingleCheck(
  stage: Exclude<RunnableStage, { command: string[] }>,
  root: string,
  ctx?: StageContext,
): Promise<number> {
  try {
    return stage.asyncHeavy
      ? await stage.check(root, ctx)
      : await stage.check(root);
  } catch (error: unknown) {
    return couldNotCheck(
      stage.name,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function runSingleCommandSafe(
  stage: Extract<RunnableStage, { command: string[] }>,
  root: string,
  buffered: boolean,
  extraEnv?: Record<string, string>,
): Promise<BufferedResult> {
  try {
    return await spawnCommandStage(stage, root, buffered, extraEnv);
  } catch (error) {
    const status = couldNotCheck(
      stage.name,
      error instanceof Error ? error.message : String(error),
    );
    return { status, stdout: "", stderr: "" };
  }
}

function writeStream(stream: NodeJS.WriteStream, text: string): void {
  if (!text) return;
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

/** Report a failing stage's output and exit status as soon as it finishes. */
function reportFailure(
  stage: RunnableStage,
  status: number,
  out?: BufferedResult,
): void {
  if (out) {
    writeStream(process.stdout, out.stdout);
    writeStream(process.stderr, out.stderr);
  }
  process.stderr.write(`gates: ${stage.name} failed (exit ${status})\n`);
}

interface BatchPlan {
  commandIndices: number[];
  asyncCheckIndices: number[];
  syncCheckIndices: number[];
}

function classifyBatch(stages: RunnableStage[]): BatchPlan {
  const plan: BatchPlan = {
    commandIndices: [],
    asyncCheckIndices: [],
    syncCheckIndices: [],
  };
  stages.forEach((stage, i) => {
    if ("command" in stage) plan.commandIndices.push(i);
    else if (stage.asyncHeavy || ASYNC_HEAVY_CHECKS.has(stage.name))
      plan.asyncCheckIndices.push(i);
    else plan.syncCheckIndices.push(i);
  });
  return plan;
}

async function runAndReportCheck(
  stages: RunnableStage[],
  index: number,
  root: string,
  statuses: number[],
  ctx: StageContext,
): Promise<void> {
  const stage = stages[index] as Exclude<RunnableStage, { command: string[] }>;
  const status = await runSingleCheck(stage, root, ctx);
  statuses[index] = status;
  if (status !== 0) reportFailure(stage, status);
}

async function runSyncChecks(
  stages: RunnableStage[],
  plan: BatchPlan,
  root: string,
  statuses: number[],
  semaphore: Semaphore,
  ctx: StageContext,
): Promise<void> {
  if (plan.syncCheckIndices.length === 0) return;
  // Hold one slot from the shared budget while synchronous checks occupy the
  // main thread, yielding between checks so completed subprocesses report
  // immediately.
  await semaphore.run(async () => {
    for (const index of plan.syncCheckIndices) {
      await Bun.sleep(0);
      await runAndReportCheck(stages, index, root, statuses, ctx);
    }
  });
}

async function runCommandBatch(
  stages: RunnableStage[],
  plan: BatchPlan,
  root: string,
  bufferedOutputs: Map<number, BufferedResult>,
  statuses: number[],
  semaphore: Semaphore,
  concurrency: number,
  extraEnv?: Record<string, string>,
): Promise<void> {
  const workers = Math.min(concurrency, plan.commandIndices.length);
  if (workers === 0) return;
  let nextPos = 0;

  const worker = async (): Promise<void> => {
    while (nextPos < plan.commandIndices.length) {
      const index = plan.commandIndices[nextPos++] as number;
      const stage = stages[index] as Extract<
        RunnableStage,
        { command: string[] }
      >;
      const res = await semaphore.run(() =>
        runSingleCommandSafe(stage, root, true, extraEnv),
      );
      statuses[index] = res.status;
      if (res.status !== 0) reportFailure(stage, res.status, res);
      else bufferedOutputs.set(index, res);
    }
  };

  await Promise.all(Array.from({ length: workers }, worker));
}

async function runConcurrentBatch(
  stages: RunnableStage[],
  root: string,
  options: RunStagesOptions,
  extraEnv?: Record<string, string>,
): Promise<StageOutcome[]> {
  const concurrency = runnerConcurrency(
    availableParallelism(),
    options.maxConcurrency,
  );
  const semaphore = new Semaphore(concurrency);
  const ctx: StageContext = {
    withSlot: (fn) => semaphore.run(fn),
    concurrency,
    env: { ...process.env, ...extraEnv },
  };
  if (stages.length === 1) {
    const only = stages[0] as RunnableStage;
    const status =
      "command" in only
        ? (await runSingleCommandSafe(only, root, false, extraEnv)).status
        : await runSingleCheck(only, root, ctx);
    if (status !== 0) reportFailure(only, status);
    return [{ name: only.name, status }];
  }

  const plan = classifyBatch(stages);
  const statuses = new Array<number>(stages.length).fill(2);
  const bufferedOutputs = new Map<number, BufferedResult>();

  // Start synchronous checks first so they claim their single slot before
  // command workers fill the remaining cores.
  await Promise.all([
    runSyncChecks(stages, plan, root, statuses, semaphore, ctx),
    runCommandBatch(
      stages,
      plan,
      root,
      bufferedOutputs,
      statuses,
      semaphore,
      concurrency,
      extraEnv,
    ),
    Promise.all(
      plan.asyncCheckIndices.map((index) =>
        runAndReportCheck(stages, index, root, statuses, ctx),
      ),
    ),
  ]);

  for (let i = 0; i < stages.length; i++) {
    const out = bufferedOutputs.get(i);
    if (!out) continue;
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(out.stderr);
  }
  return stages.map((stage, i) => ({
    name: stage.name,
    status: statuses[i] ?? 2,
  }));
}

/**
 * Split `stages` around any test or prepare stage, running each concurrent
 * batch under one shared `repoFiles()` snapshot and one shared import graph,
 * and bounded CPU slot budget, and each test or prepare stage alone with
 * inherited stdio. Every stage after a passed prepare stage runs with
 * `root` named prepared (`PREPARED_ENV`), so the root scripts that prepare
 * the protocol when run alone (`typecheck`, `build`, `test` and the scanners)
 * leave the files they and the stages beside them read as that stage wrote
 * them. Stages before it, or after a failed one, run with no mark, whatever
 * this process inherited, and prepare for themselves.
 */
export async function runStagesConcurrent(
  stages: RunnableStage[],
  root: string,
  options: RunStagesOptions = {},
): Promise<StageOutcome[]> {
  return withRepoFilesCache(() =>
    withImportGraphCache(async () => {
      const outcomes: StageOutcome[] = [];
      let batch: RunnableStage[] = [];
      let extraEnv: Record<string, string> = { [PREPARED_ENV]: "" };
      const flush = async () => {
        if (batch.length === 0) return;
        outcomes.push(
          ...(await runConcurrentBatch(batch, root, options, extraEnv)),
        );
        batch = [];
      };
      for (const stage of stages) {
        if (isTestStage(stage) || isPrepareStage(stage)) {
          await flush();
          outcomes.push(
            ...(await runConcurrentBatch([stage], root, options, extraEnv)),
          );
          if (isPrepareStage(stage))
            extraEnv = {
              [PREPARED_ENV]:
                outcomes.at(-1)?.status === 0 ? realpathSync(root) : "",
            };
        } else {
          batch.push(stage);
        }
      }
      await flush();
      return outcomes;
    }),
  );
}
