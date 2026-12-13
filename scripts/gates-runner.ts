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

export type RunnableStage = { name: string } & (
  | { command: string[]; env?: Record<string, string | undefined> }
  | { check: (root: string) => number | Promise<number> }
);

export interface StageOutcome {
  name: string;
  status: number;
}

const ASYNC_HEAVY_CHECKS = new Set(["bun scripts/check-generated-files.ts"]);

const POSIX = process.platform !== "win32";
/** How long a terminated stage's descendants may take to exit, in ms. */
const GRACE_MS = 2_000;

/** End the process tree `pid` leads: its group on POSIX, the process itself elsewhere. */
function killTree(pid: number, signal: NodeJS.Signals): void {
  if (POSIX) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Already gone; fall through to the single-process kill.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

function isTestStage(stage: RunnableStage): boolean {
  if (!("command" in stage)) return false;
  const [first, second] = stage.command;
  return (first === "run" && second === "test") || first === "scripts/test.ts";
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
  const child = Bun.spawn([process.execPath, ...stage.command], {
    cwd: root,
    env,
    stdin: "ignore",
    detached: POSIX,
    stdout: buffered ? "pipe" : "inherit",
    stderr: buffered ? "pipe" : "inherit",
  });
  const output = buffered
    ? Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
    : Promise.resolve(["", ""] as const);
  let timedOut = false;
  let escalate: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child.pid, "SIGTERM");
    escalate = setTimeout(() => killTree(child.pid, "SIGKILL"), GRACE_MS);
  }, timeoutSec() * 1000);
  // The stage's end, not its output's: a descendant it left running can hold
  // the pipes open, and ending the tree is what closes them.
  const status = await child.exited;
  killTree(child.pid, "SIGKILL");
  const [stdout, stderr] = await output;
  clearTimeout(timer);
  if (escalate) clearTimeout(escalate);
  if (timedOut) {
    return {
      status: couldNotCheck(stage.name, `${stage.name} timed out`),
      stdout,
      stderr,
    };
  }
  return { status, stdout, stderr };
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
      if (isTestStage(stage)) {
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
