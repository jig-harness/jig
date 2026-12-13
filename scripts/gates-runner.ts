// Concurrent stage execution and HEAD-output sharing for scripts/gates.ts.
//
// Keeps every stage's outcome in its exact declaration order while overlapping
// independent subprocess commands (`lint`, `format:check`, `typecheck`, `pins`,
// `deadcode`, `audit`, `quality`, `build`), async-heavy repository checks
// (`check-generated-files`, `check-plugin`, `check-records-registry`), and
// synchronous repository checks sharing one memoized `repoFiles()` snapshot.
// Test stages always run alone with inherited stdio so live output streams
// cleanly without CPU contention.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { withRepoFilesCache } from "../lib/files.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { EXPORT_HEAD_ENV } from "../modules/M1-gates-enforcement-ladder/reference/ratchet/ratchet-fast.ts";
import { swallow } from "../plugin/shared/errors.ts";
import { isRecord } from "../plugin/shared/guards.ts";

export type RunnableStage = { name: string } & (
  | { command: string[]; env?: Record<string, string | undefined> }
  | { check: (root: string) => number | Promise<number> }
);

export interface StageOutcome {
  name: string;
  status: number;
}

const ASYNC_HEAVY_CHECKS = new Set([
  "bun scripts/check-generated-files.ts",
  "bun scripts/check-plugin.ts",
  "bun scripts/check-records-registry.ts",
]);

const BIOME_RATCHET_COMMAND = JSON.stringify([
  "biome",
  "lint",
  "--reporter=json",
  "--max-diagnostics=none",
  ".",
]);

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
    stdout: buffered ? "pipe" : "inherit",
    stderr: buffered ? "pipe" : "inherit",
  });
  if (!buffered) {
    return { status: await child.exited, stdout: "", stderr: "" };
  }
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { status, stdout, stderr };
}

/**
 * Reuse `bun run quality`'s exported HEAD Biome result when it passed cleanly
 * (exit 0), skipping a second full-repo Biome run. When Biome failed or the
 * ratchet did not export a verified pass, fall back to `bun run lint` so the
 * caller gets Biome's human-formatted diagnostics.
 */
async function resolveLintFromQuality(
  stage: Extract<RunnableStage, { command: string[] }>,
  root: string,
  exportDir: string,
): Promise<BufferedResult> {
  const file = join(exportDir, "biome.json");
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (
        isRecord(parsed) &&
        parsed.format === "biome-json" &&
        JSON.stringify(parsed.command) === BIOME_RATCHET_COMMAND &&
        parsed.code === 0
      ) {
        return { status: 0, stdout: "", stderr: "" };
      }
    } catch (error) {
      swallow(error, "unreadable exported biome result; falling back to lint");
    }
  }
  return runSingleCommandSafe(stage, root, true);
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
  } catch (error: unknown) {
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
  lintIndex: number;
  qualityIndex: number;
}

function classifyBatch(stages: RunnableStage[]): BatchPlan {
  const plan: BatchPlan = {
    commandIndices: [],
    asyncCheckIndices: [],
    syncCheckIndices: [],
    lintIndex: -1,
    qualityIndex: -1,
  };
  stages.forEach((stage, i) => {
    if ("command" in stage) {
      plan.commandIndices.push(i);
      if (stage.name === "bun run lint") plan.lintIndex = i;
      if (stage.name === "bun run quality") plan.qualityIndex = i;
    } else if (ASYNC_HEAVY_CHECKS.has(stage.name)) {
      plan.asyncCheckIndices.push(i);
    } else {
      plan.syncCheckIndices.push(i);
    }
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
  // (lint -> quality, generated-files workers, command pool) schedule promptly
  // instead of waiting behind the full synchronous check queue.
  for (const index of plan.syncCheckIndices) {
    await Bun.sleep(0);
    const stage = stages[index] as Extract<
      RunnableStage,
      { check: (root: string) => number | Promise<number> }
    >;
    statuses[index] = await runSingleCheck(stage, root);
  }
}

async function executeCommandStage(
  stage: Extract<RunnableStage, { command: string[] }>,
  index: number,
  plan: BatchPlan,
  root: string,
  exportDir: string | undefined,
  shareBiome: boolean,
): Promise<BufferedResult> {
  if (shareBiome && index === plan.lintIndex && exportDir !== undefined) {
    return resolveLintFromQuality(stage, root, exportDir);
  }
  const extraEnv =
    shareBiome && index === plan.qualityIndex && exportDir !== undefined
      ? { [EXPORT_HEAD_ENV]: exportDir }
      : undefined;
  return runSingleCommandSafe(stage, root, true, extraEnv);
}

async function runCommandBatch(
  stages: RunnableStage[],
  plan: BatchPlan,
  root: string,
  exportDir: string | undefined,
  bufferedOutputs: Map<number, BufferedResult>,
  statuses: number[],
): Promise<void> {
  const shareBiome =
    exportDir !== undefined &&
    plan.lintIndex >= 0 &&
    plan.qualityIndex >= 0 &&
    existsSync(join(root, "tools/quality/ratchet.jsonc"));
  // Start `bun run quality` first so its HEAD + BASE measurements begin at t=0
  // and overlap with all other stages; `bun run lint` reuses its HEAD Biome
  // pass once quality finishes (falling back to a pretty lint run on failure).
  const deferredLint = shareBiome ? plan.lintIndex : -1;
  const others = plan.commandIndices.filter(
    (i) => i !== deferredLint && (!shareBiome || i !== plan.qualityIndex),
  );
  const immediate = shareBiome ? [plan.qualityIndex, ...others] : others;
  const concurrency = Math.max(
    1,
    Math.min(4, availableParallelism(), immediate.length || 1),
  );
  let nextPos = 0;

  const executeOne = async (index: number): Promise<void> => {
    const stage = stages[index] as Extract<
      RunnableStage,
      { command: string[] }
    >;
    const res = await executeCommandStage(
      stage,
      index,
      plan,
      root,
      exportDir,
      shareBiome,
    );
    bufferedOutputs.set(index, res);
    statuses[index] = res.status;
  };

  const qualityResolver = Promise.withResolvers<void>();
  const worker = async (): Promise<void> => {
    while (nextPos < immediate.length) {
      const index = immediate[nextPos++] as number;
      try {
        await executeOne(index);
      } finally {
        if (shareBiome && index === plan.qualityIndex)
          qualityResolver.resolve();
      }
    }
  };

  const immediatePool = Promise.all(
    Array.from({ length: concurrency }, worker),
  );
  if (deferredLint >= 0) {
    await qualityResolver.promise;
    await executeOne(deferredLint);
  }
  await immediatePool;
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
  const needsCache =
    plan.qualityIndex >= 0 &&
    existsSync(join(root, "tools/quality/ratchet.jsonc"));
  const headCacheDir = needsCache
    ? mkdtempSync(join(tmpdir(), "jig-ratchet-head-"))
    : undefined;
  const statuses = new Array<number>(stages.length).fill(2);
  const bufferedOutputs = new Map<number, BufferedResult>();

  try {
    const commandsPromise = runCommandBatch(
      stages,
      plan,
      root,
      headCacheDir,
      bufferedOutputs,
      statuses,
    );
    const asyncChecksPromise = Promise.all(
      plan.asyncCheckIndices.map(async (index) => {
        const stage = stages[index] as Extract<
          RunnableStage,
          { check: (root: string) => number | Promise<number> }
        >;
        statuses[index] = await runSingleCheck(stage, root);
      }),
    );
    await runSyncChecks(stages, plan, root, statuses);
    await Promise.all([commandsPromise, asyncChecksPromise]);
  } finally {
    if (headCacheDir !== undefined)
      rmSync(headCacheDir, { recursive: true, force: true });
  }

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
