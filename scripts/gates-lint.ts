import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBaseRef } from "../lib/base-ref.ts";
import { cli, strictOptions } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";
import {
  changedFilesFromWorktree,
  defaultGitRunner,
} from "../plugin/shared/change-areas/resolve.ts";
import { isRecord } from "../plugin/shared/guards.ts";
import { main as withResourceLock } from "../plugin/shared/resource-lock.ts";
import { MAX_TEST_COMMAND_LENGTH } from "./area-validation.ts";
import { ciRun } from "./dispatch-gates.ts";

type Env = Record<string, string | undefined>;
const biome = fileURLToPath(import.meta.resolve("@biomejs/biome/bin/biome"));
const lint = [process.execPath, biome, "lint"];

export function lintEnv(env: Env, cores = availableParallelism()): Env {
  const threads = String(Math.min(2, cores));
  // Admission estimates the cost of every fresh holder using the incoming
  // command's estimate. Keep the shared default for a mix of lint and tests.
  return { ...env, RAYON_NUM_THREADS: threads };
}

// The repository's Biome configuration, its Grit plugins, ignore files,
// and inputs that can change the installed linter or its project scanner.
function changesLintSettings(path: string): boolean {
  return (
    /(^|\/)(?:biome\.jsonc?|\.(?:gitignore|ignore)|tsconfig[^/]*\.json|package\.json|bun\.lockb?|mise\.toml)$/.test(
      path,
    ) || path.endsWith(".grit")
  );
}

function changedPaths(root: string, env: Env): string[] {
  return changedFilesFromWorktree(resolveBaseRef(root, env), (args) =>
    defaultGitRunner(["-C", root, ...args]),
  );
}

/**
 * A relative Biome extension can have any name. Follow local settings from
 * each checked-in config (including nested projects). If an extension
 * cannot be traced to a local file, leave its interpretation to Biome.
 */
function configFallback(root: string, paths: string[]): string | undefined {
  const changed = new Set(paths);
  const stack = defaultGitRunner([
    "-C",
    root,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ":(glob)**/biome.json",
    ":(glob)**/biome.jsonc",
  ])
    .split("\0")
    .filter(Boolean);
  const seen = new Set<string>();
  while (stack.length) {
    const path = stack.pop() as string;
    if (seen.has(path)) continue;
    seen.add(path);
    if (changed.has(path))
      return `lint setting changed: ${JSON.stringify(path)}`;
    stack.push(...configExtensions(root, path));
  }
  return undefined;
}

class LintSettingsError extends Error {}

function configExtensions(root: string, path: string): string[] {
  const config: unknown = Bun.JSONC.parse(
    readFileSync(join(root, path), "utf8"),
  );
  if (!isRecord(config) || !Array.isArray(config.extends)) return [];
  const extensions: string[] = [];
  for (const item of config.extends as unknown[]) {
    if (item === "//") {
      extensions.push(
        ...["biome.json", "biome.jsonc"].filter((name) =>
          lstatSync(join(root, name), { throwIfNoEntry: false })?.isFile(),
        ),
      );
      continue;
    }
    if (typeof item !== "string" || !/^\.{1,2}\//.test(item))
      throw new LintSettingsError(
        `Biome resolves an external setting in ${JSON.stringify(path)}`,
      );
    const local = relative(root, resolve(root, dirname(path), item));
    if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`))
      throw new LintSettingsError(
        `Biome resolves a setting outside the checkout in ${JSON.stringify(path)}`,
      );
    extensions.push(local.split(sep).join("/"));
  }
  return extensions;
}

async function wholeTree(
  env: Env,
  reason: string,
  paths: string[] = [],
): Promise<number> {
  console.log(`lint: whole tree (${reason})`);
  if (ciRun(env))
    return withResourceLock([...lint, "."], { ...env, CI: "true" });
  if (!paths.length) return withResourceLock([...lint, "."], env);
  const tmp = mkdtempSync(join(tmpdir(), "jig-lint-"));
  const file = join(tmp, "biome.txt");
  try {
    const status = await withResourceLock(
      [...lint, "--verbose", "--colors=off", `--reporter-file=${file}`, "."],
      env,
    );
    // The lock can time out before Biome is started.
    const output = lstatSync(file, { throwIfNoEntry: false })
      ? readFileSync(file, "utf8")
      : "";
    if (!output && status !== 0) return status;
    return reportLint(output, paths, status, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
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
  if (errors) process.stderr.write(errors);
  return reportLint(output, paths, status);
}

function reportLint(
  output: string,
  paths: string[],
  status: number,
  whole = false,
): number {
  // Biome's verbose reporter lists the paths it processed using a plain
  // marker on stdout and a Unicode marker when it writes a report file.
  const list =
    /^ {2}[iℹ] Files processed:\r?\n([\s\S]*?)^ {2}[iℹ] Files fixed:\r?$/m.exec(
      output,
    );
  if (!list) {
    if (output) process.stdout.write(output);
    const reason = `Biome did not provide its processed-file list for ${paths.map((path) => JSON.stringify(path)).join(", ")}`;
    const unknown = couldNotCheck("lint", reason);
    return status || unknown;
  }
  // Whole-tree fallbacks print diagnostics and totals without dumping the
  // inventory of all unchanged files into the gate log.
  process.stdout.write(
    whole ? `${output.replace(list[1] ?? "", "\n")}\n` : output,
  );
  const processed = new Set(
    [...(list[1] ?? "").matchAll(/^ {2}- (.*)\r?$/gm)].map(([, path]) =>
      process.platform === "win32" ? path?.replaceAll("\\", "/") : path,
    ),
  );
  for (const path of paths)
    if (!processed.has(path))
      skipped(path, "Biome did not process it; see its report");
  return status;
}

function pathStat(path: string) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

function presentPaths(root: string, paths: string[]): string[] {
  return paths.filter((path) => {
    const stat = pathStat(join(root, path));
    if (stat?.isFile()) return true;
    skipped(path, stat ? "not a regular file" : "removed");
    return false;
  });
}

async function scopedLint(present: string[], env: Env): Promise<number> {
  console.log(
    "lint: changed paths only; other files are left to whole-tree lint",
  );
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
  if (paths.some((path) => path.includes("\ufffd")))
    return couldNotCheck(
      "lint",
      "Git reported a changed path that could not be decoded unambiguously as UTF-8",
    );
  const present = presentPaths(root, paths);
  const setting = paths.find(changesLintSettings);
  if (setting)
    return wholeTree(
      bounded,
      `lint setting changed: ${JSON.stringify(setting)}`,
      present,
    );
  if (paths.some((path) => /[\r\n]/.test(path)))
    return wholeTree(bounded, "a changed path contains a line break", present);
  let fallback: string | undefined;
  try {
    if (paths.length) fallback = configFallback(root, paths);
  } catch (error: unknown) {
    fallback = `could not inspect Biome settings: ${String(error)}`;
  }
  if (fallback) return wholeTree(bounded, fallback, present);
  return scopedLint(present, bounded);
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
