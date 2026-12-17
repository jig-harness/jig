// Concurrent stage execution for scripts/gates.ts.
//
// Keeps every stage's outcome in its exact declaration order while overlapping
// independent subprocess commands (`lint`, `format:check`, `typecheck`, `pins`,
// `deadcode`, `audit`, `quality`, `build`), async-heavy repository checks
// (`check-generated-files`), and synchronous repository checks sharing one
// memoized `repoFiles()` snapshot. Test stages always run alone with inherited
// stdio so live output streams cleanly without CPU contention.
import { availableParallelism } from "node:os";
import { timeoutSec } from "../lib/bounded-shell.ts";
import { withRepoFilesCache } from "../lib/files.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { readBounded, spawnRooted } from "../lib/tree-root.ts";

export type RunnableStage = { name: string } & (
  | { command: string[]; env?: Record<string, string | undefined> }
  | { check: (root: string) => number | Promise<number> }
);

export interface StageOutcome {
  name: string;
  status: number;
}

const ASYNC_HEAVY_CHECKS = new Set(["bun scripts/check-generated-files.ts"]);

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
  // `buffered` is what chose the pipes; the union of the two spawns' types
  // does not carry that into `child`.
  const piped = tree.child as Bun.Subprocess<"ignore", "pipe", "pipe">;
  const output = buffered
    ? Promise.all([
        readBounded(piped.stdout, tree.ended),
        readBounded(piped.stderr, tree.ended),
      ])
    : Promise.resolve([
        { text: "", complete: true },
        { text: "", complete: true },
      ] as const);
  // The stage's end, not its output's: a descendant it left running can hold
  // the pipes open, and ending the tree is what closes them. The deadline
  // bounds the stage, which has ended; the read has its own bound.
  const end = await tree.ended;
  tree.end("SIGKILL");
  const [stdout, stderr] = await output;
  tree.release();
  if (tree.timedOut()) {
    return {
      status: couldNotCheck(stage.name, `${stage.name} timed out`),
      stdout: stdout.text,
      stderr: stderr.text,
    };
  }
  // A stage whose output was cut off at the read's grace did not report all
  // of it, so its output cannot be read as what the stage said.
  if (!stdout.complete || !stderr.complete)
    return {
      status: couldNotCheck(
        stage.name,
        `${stage.name} ended before its output was read`,
      ),
      stdout: stdout.text,
      stderr: stderr.text,
    };
  // A stage whose root ended before it reported the command's code was ended
  // from outside, which cannot pass: it never looked like one.
  if (!end.reported)
    return {
      status: couldNotCheck(stage.name, `${stage.name} ended without a status`),
      stdout: stdout.text,
      stderr: stderr.text,
    };
  return { status: end.code, stdout: stdout.text, stderr: stderr.text };
}

async function runSingleCheck(
  stage: Extract<
    RunnableStage,
    { check: (root: string) => number | Promise<number> }
  >,
  root: string,
): Promise<number> {
  try {
    return await stage.check(root);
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
    else if (ASYNC_HEAVY_CHECKS.has(stage.name)) plan.asyncCheckIndices.push(i);
    else plan.syncCheckIndices.push(i);
  });
  return plan;
}

async function runSyncChecks(
  stages: RunnableStage[],
  plan: BatchPlan,
  root: string,
  statuses: number[],
): Promise<void> {
  // Yield between synchronous repository checks so subprocess completions
  // (lint, generated-files workers, command pool) schedule promptly instead
  // of waiting behind the full synchronous check queue.
  for (const index of plan.syncCheckIndices) {
    await Bun.sleep(0);
    const stage = stages[index] as Extract<
      RunnableStage,
      { check: (root: string) => number | Promise<number> }
    >;
    statuses[index] = await runSingleCheck(stage, root);
  }
}

async function runCommandBatch(
  stages: RunnableStage[],
  plan: BatchPlan,
  root: string,
  bufferedOutputs: Map<number, BufferedResult>,
  statuses: number[],
): Promise<void> {
  const concurrency = Math.max(
    1,
    Math.min(4, availableParallelism(), plan.commandIndices.length || 1),
  );
  let nextPos = 0;

  const worker = async (): Promise<void> => {
    while (nextPos < plan.commandIndices.length) {
      const index = plan.commandIndices[nextPos++] as number;
      const stage = stages[index] as Extract<
        RunnableStage,
        { command: string[] }
      >;
      const res = await runSingleCommandSafe(stage, root, true);
      bufferedOutputs.set(index, res);
      statuses[index] = res.status;
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
}

async function runConcurrentBatch(
  stages: RunnableStage[],
  root: string,
): Promise<StageOutcome[]> {
  if (stages.length === 1) {
    const only = stages[0] as RunnableStage;
    const status =
      "command" in only
        ? (await runSingleCommandSafe(only, root, false)).status
        : await runSingleCheck(only, root);
    return [{ name: only.name, status }];
  }

  const plan = classifyBatch(stages);
  const statuses = new Array<number>(stages.length).fill(2);
  const bufferedOutputs = new Map<number, BufferedResult>();

  await Promise.all([
    runCommandBatch(stages, plan, root, bufferedOutputs, statuses),
    Promise.all(
      plan.asyncCheckIndices.map(async (index) => {
        const stage = stages[index] as Extract<
          RunnableStage,
          { check: (root: string) => number | Promise<number> }
        >;
        statuses[index] = await runSingleCheck(stage, root);
      }),
    ),
    runSyncChecks(stages, plan, root, statuses),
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
 * Split `stages` around any test stage, running each non-test batch
 * concurrently under one shared `repoFiles()` snapshot and each test stage
 * alone with inherited stdio.
 */
export async function runStagesConcurrent(
  stages: RunnableStage[],
  root: string,
): Promise<StageOutcome[]> {
  return withRepoFilesCache(async () => {
    const outcomes: StageOutcome[] = [];
    let batch: RunnableStage[] = [];
    const flush = async () => {
      if (batch.length === 0) return;
      outcomes.push(...(await runConcurrentBatch(batch, root)));
      batch = [];
    };
    for (const stage of stages) {
      if (isTestStage(stage) || isPrepareStage(stage)) {
        await flush();
        outcomes.push(...(await runConcurrentBatch([stage], root)));
      } else {
        batch.push(stage);
      }
    }
    await flush();
    return outcomes;
  });
}
