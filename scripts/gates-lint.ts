import { lstatSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBaseRef } from "../lib/base-ref.ts";
import { cli, strictOptions } from "../lib/cli.ts";
import {
  changedFilesFromWorktree,
  defaultGitRunner,
} from "../plugin/shared/change-areas/resolve.ts";
import { main as withResourceLock } from "../plugin/shared/resource-lock.ts";
import { MAX_TEST_COMMAND_LENGTH } from "./area-validation.ts";
import { ciRun } from "./dispatch-gates.ts";

type Env = Record<string, string | undefined>;
const biome = fileURLToPath(import.meta.resolve("@biomejs/biome/bin/biome"));
const lint = [process.execPath, biome, "lint"];

export function lintEnv(env: Env, cores = availableParallelism()): Env {
  const threads = String(Math.min(2, cores));
  return { ...env, RAYON_NUM_THREADS: threads, LOCK_RUN_COST: threads };
}

// The repository's Biome configuration, its Grit plugins, ignore files,
// and inputs that can change the installed linter or its project scanner.
function changesLintSettings(path: string): boolean {
  return (
    /(^|\/)(?:biome\.jsonc?|\.(?:gitignore|ignore)|tsconfig[^/]*\.json)$/.test(
      path,
    ) ||
    path.endsWith(".grit") ||
    ["package.json", "bun.lock"].includes(path)
  );
}

function changedPaths(root: string, env: Env): string[] {
  return changedFilesFromWorktree(resolveBaseRef(root, env), (args) =>
    defaultGitRunner(["-C", root, ...args]),
  );
}

async function wholeTree(env: Env, reason: string): Promise<number> {
  console.log(`lint: whole tree (${reason})`);
  return withResourceLock(
    [...lint, "."],
    ciRun(env) ? { ...env, CI: "true" } : env,
  );
}

function skipped(path: string, reason: string): void {
  console.log(`lint: skipped ${JSON.stringify(path)} (${reason})`);
}

function lintBatches(paths: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const path of paths) {
    // Budget for quoting on Windows as well as the bytes in the file name.
    const length = 2 * Buffer.byteLength(path) + 5;
    if (size + length > MAX_TEST_COMMAND_LENGTH && batch.length) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(path);
    size += length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function lintBatch(paths: string[], env: Env): Promise<number> {
  const child = Bun.spawn(
    [
      ...lint,
      "--verbose",
      "--colors=off",
      "--no-errors-on-unmatched",
      ...paths.map((path) => `./${path}`),
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (output) process.stdout.write(output);
  if (errors) process.stderr.write(errors);
  // Biome's verbose reporter lists exactly the paths it processed. Keep its
  // ignore and supported-file rules authoritative, including user overrides.
  const list =
    /^  i Files processed:\r?\n([\s\S]*?)^  i Files fixed:\r?$/m.exec(
      output,
    )?.[1] ?? "";
  const processed = new Set(
    [...list.matchAll(/^  - (.*)\r?$/gm)].map(([, path]) =>
      process.platform === "win32" ? path?.replaceAll("\\", "/") : path,
    ),
  );
  for (const path of paths)
    if (!processed.has(path))
      skipped(path, "Biome did not process it; see its report");
  return status;
}

async function scopedLint(
  root: string,
  paths: string[],
  env: Env,
): Promise<number> {
  console.log(
    "lint: changed paths only; other files are left to whole-tree lint",
  );
  const present = paths.filter((path) => {
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (stat?.isFile()) return true;
    skipped(path, stat ? "not a regular file" : "removed");
    return false;
  });
  if (!present.length) console.log("lint: skipped (no changed files to lint)");
  const statuses: number[] = [];
  for (const batch of lintBatches(present))
    statuses.push(await lintBatch(batch, env));
  return statuses.includes(1)
    ? 1
    : (statuses.find((status) => status !== 0) ?? 0);
}

async function run(changed: boolean, env: Env): Promise<number> {
  const bounded = lintEnv(env);
  if (!changed || ciRun(env)) return wholeTree(bounded, "full lint requested");
  const root = process.cwd();
  let paths: string[];
  try {
    paths = changedPaths(root, env);
  } catch (error: unknown) {
    return wholeTree(bounded, `could not determine changes: ${String(error)}`);
  }
  const setting = paths.find(changesLintSettings);
  if (setting)
    return wholeTree(
      bounded,
      `lint setting changed: ${JSON.stringify(setting)}`,
    );
  if (paths.some((path) => /[\r\n]/.test(path)))
    return wholeTree(bounded, "a changed path contains a line break");
  return scopedLint(root, paths, bounded);
}

if (import.meta.main) {
  cli(() => {
    const { values } = strictOptions(
      {
        args: process.argv.slice(2),
        options: { changed: { type: "boolean" } },
      },
      "usage: bun scripts/gates-lint.ts [--changed]",
    );
    return run(values.changed === true, process.env);
  });
}
