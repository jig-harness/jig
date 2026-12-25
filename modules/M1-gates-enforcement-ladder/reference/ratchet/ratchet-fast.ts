// Concurrent measurement helpers for ratchet.ts:
// - share one file listing and file-text cache across file-lines/grep counters;
// - run subprocess counters concurrently with bounded concurrency and a
//   per-command deadline, stopping the pool at the first fatal failure so
//   every active worker settles before the caller cleans up.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
} from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { timeoutSec } from "../../../../lib/bounded-shell.ts";
import {
  readBounded,
  settleRooted,
  spawnRooted,
} from "../../../../lib/tree-root.ts";
import { LEAKY_GIT_ENV } from "../../../../plugin/shared/guarded-git-spawn.ts";
import { readable } from "./ratchet-common.ts";
import { fileLineCounts } from "./ratchet-file-lines.ts";
import { CountsError, parseCountsJson } from "./ratchet-json.ts";
import type {
  Counter,
  Counts,
  Measured,
  RatchetConfig,
} from "./ratchet-types.ts";

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type ParseBiomeFn = (stdout: string) => Measured;
export type ParseTscFn = (stdout: string) => Counts;
export type GitQueryFn = (args: string[], cwd: string) => string | undefined;

export function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (
      v !== undefined &&
      !(LEAKY_GIT_ENV as readonly string[]).includes(k.toUpperCase())
    )
      env[k] = v;
  return env;
}

function resolveBin(name: string, cwd: string): string {
  const path = `${join(cwd, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}`;
  return Bun.which(name, { PATH: path }) ?? name;
}

/**
 * Run `cmd` asynchronously in `cwd`, keeping node_modules/.bin first on PATH.
 * The command and its descendants are ended when `JIG_COMMAND_TIMEOUT_SEC`
 * passes, so an exited leader whose descendant holds a descriptor cannot keep
 * the await pending.
 */
export async function runAsync(
  cmd: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<CommandResult> {
  const [name = "", ...args] = cmd;
  // The output is read after the command ends, so `spawnRooted` owns its
  // tree through the read: it ends the tree, validates the deadline before
  // the command starts, and forwards this process's cancellation to it. A
  // descendant that detached itself can still hold the pipe, so the read is
  // bounded and says whether it was read to its end.
  const seconds = timeoutSec();
  const tree = spawnRooted([resolveBin(name, cwd), ...args], {
    cwd,
    env: { ...cleanEnv(), ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: seconds,
  });
  const settled = settleRooted(tree);
  const output = Promise.all([
    readBounded(tree.child.stdout, settled),
    readBounded(tree.child.stderr, settled),
  ]);
  const [{ end, rootGone, cleanupError, timedOut }, [stdout, stderr]] =
    await Promise.all([settled, output]);
  tree.release();
  if (!rootGone)
    throw new CountsError(`${cmd.join(" ")} kept running after it was ended`);
  if (cleanupError)
    throw new CountsError(
      `${cmd.join(" ")} process tree cleanup failed: ${cleanupError}`,
    );
  if (timedOut)
    throw new CountsError(`${cmd.join(" ")} timed out after ${seconds}s`);
  // A command whose output was cut off at the read's grace did not report all
  // of it, so the text cannot be parsed as what the command said.
  if (!stdout.complete || !stderr.complete)
    throw new CountsError(`${cmd.join(" ")} ended before its output was read`);
  if (!end.reported)
    throw new CountsError(`${cmd.join(" ")} ended without a status`);
  // A signalled command has a numeric code here; report it as statusless.
  const code = end.signalCode ? null : end.code;
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function sameFile(a: string, b: string, left: Stats, right: Stats): boolean {
  return (
    left.size === right.size &&
    (left.mode & 0o111) === (right.mode & 0o111) &&
    readFileSync(a).equals(readFileSync(b))
  );
}

function sameFolder(a: string, b: string): boolean {
  const names = readdirSync(a).sort();
  const others = readdirSync(b).sort();
  return (
    names.length === others.length &&
    names.every(
      (name, i) =>
        name === others[i] && sameEntry(join(a, name), join(b, name)),
    )
  );
}

/**
 * Whether two paths hold the same entries and bytes, files git ignores
 * included. A link never counts as the same: a copied one leads out of the
 * tree it is copied into.
 */
function sameEntry(a: string, b: string): boolean {
  const left = lstatSync(a, { throwIfNoEntry: false });
  const right = lstatSync(b, { throwIfNoEntry: false });
  if (!left || !right) return left === right;
  if (left.isFile() && right.isFile()) return sameFile(a, b, left, right);
  return left.isDirectory() && right.isDirectory() && sameFolder(a, b);
}

/**
 * Give `tree` the head's configuration and support files. Returns whether
 * that changed anything: when it did not, counting `tree` again would repeat
 * the count under its own configuration.
 */
export function copyHeadConfiguration(
  root: string,
  tree: string,
  config: RatchetConfig,
): boolean {
  const paths = [
    ...config.configs.map((c) => c.path),
    ...(config.support ?? []),
  ].filter((p) => !sameEntry(join(root, p), join(tree, p)));
  for (const p of paths) {
    rmSync(join(tree, p), { recursive: true, force: true });
    if (!existsSync(join(root, p))) continue;
    mkdirSync(dirname(join(tree, p)), { recursive: true });
    cpSync(join(root, p), join(tree, p), { recursive: true });
  }
  return paths.length > 0;
}

/** `results` when every counter was measured, else undefined. */
export function allMeasured(
  results: Map<string, Measured | Error>,
): Map<string, Measured> | undefined {
  const measured = new Map<string, Measured>();
  for (const [name, result] of results) {
    if (result instanceof Error) return undefined;
    measured.set(name, result);
  }
  return measured;
}

export function interpretCommandResult(
  c: Extract<Counter, { command: string[] }>,
  r: CommandResult,
  parseBiome: ParseBiomeFn,
  parseTsc: ParseTscFn,
): Measured {
  // Output written before a signal ended the command can parse, and undercounts.
  if (r.code === null)
    throw new CountsError(
      `${c.name}: ${c.command.join(" ")} ended without a status`,
    );
  if (c.format === "json") {
    if (r.code !== 0)
      throw new CountsError(
        `${c.name}: ${c.command.join(" ")} exited ${r.code}:\n${r.stdout}${r.stderr}`,
      );
    const counts = parseCountsJson(r.stdout);
    return { ratcheted: counts, all: counts };
  }
  if (c.format === "biome-json") {
    if (!r.stdout.trim())
      throw new Error(`${c.name}: no output from ${c.command.join(" ")}`);
    return parseBiome(r.stdout);
  }
  const counts = parseTsc(r.stdout);
  if (r.code !== 0 && counts.size === 0)
    throw new Error(
      `${c.name}: ${c.command.join(" ")} failed without findings:\n${r.stdout}${r.stderr}`,
    );
  return { ratcheted: counts, all: counts };
}

function addCount(counts: Counts, rule: string, file: string, n: number): void {
  const files = counts.get(rule) ?? new Map<string, number>();
  files.set(file, (files.get(file) ?? 0) + n);
  counts.set(rule, files);
}

/** A file's text, cached including its absence, so an unreadable file stays distinct from an empty one. */
export type TextCache = Map<string, string | undefined>;

export function readCachedText(
  tree: string,
  file: string,
  cache: TextCache,
): string | undefined {
  if (cache.has(file)) return cache.get(file);
  const text = readable(tree, file);
  cache.set(file, text);
  return text;
}

export function grepCountsWithCache(
  tree: string,
  listed: string[],
  patterns: Record<string, string>,
  files: string | undefined,
  textCache: TextCache,
): Counts {
  const counts: Counts = new Map();
  const res = Object.entries(patterns).map(
    ([rule, re]) => [rule, new RegExp(re, "g")] as const,
  );
  const only = new RegExp(files ?? "");
  for (const file of listed) {
    if (
      !file ||
      !only.test(file) ||
      file.includes("/fixtures/") ||
      file.startsWith("node_modules/")
    )
      continue;
    const text = readCachedText(tree, file, textCache) ?? "";
    for (const [rule, re] of res) {
      const n = text.match(re)?.length ?? 0;
      if (n) addCount(counts, rule, file, n);
    }
  }
  return counts;
}

function measureLocalCounter(
  tree: string,
  c: Extract<Counter, { format: "file-lines" | "grep" }>,
  historical: boolean,
  getListed: () => string[],
  textCache: TextCache,
): Measured {
  if (c.format === "file-lines") {
    const counts = fileLineCounts(tree, getListed(), c, historical, (file) =>
      readCachedText(tree, file, textCache),
    );
    return { ratcheted: counts, all: counts };
  }
  const counts = grepCountsWithCache(
    tree,
    getListed(),
    c.patterns,
    c.files,
    textCache,
  );
  return { ratcheted: counts, all: counts };
}

interface MeasureTreeOptions {
  historical: boolean;
  catchErrors: boolean;
  listedFiles: (tree: string) => string[];
  parseBiome: ParseBiomeFn;
  parseTsc: ParseTscFn;
}

type CommandCounter = Extract<Counter, { command: string[] }>;
type LocalCounter = Extract<Counter, { format: "file-lines" | "grep" }>;

async function runCommandPool(
  tree: string,
  counters: CommandCounter[],
  opts: MeasureTreeOptions,
  results: Map<string, Measured | Error>,
): Promise<void> {
  if (counters.length === 0) return;
  const concurrency = Math.max(
    1,
    Math.min(4, availableParallelism(), counters.length),
  );
  let nextIndex = 0;
  let failure: Error | undefined;
  const worker = async (): Promise<void> => {
    while (nextIndex < counters.length) {
      // A fatal failure stops scheduling new work, and every active worker
      // settles before the caller cleans up the tree.
      if (!opts.catchErrors && failure !== undefined) return;
      const counter = counters[nextIndex++] as CommandCounter;
      try {
        results.set(
          counter.name,
          await measureCommandCounter(tree, counter, opts),
        );
      } catch (error) {
        const reason =
          error instanceof Error ? error : new Error(String(error));
        if (opts.catchErrors) results.set(counter.name, reason);
        else failure ??= reason;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (failure !== undefined) throw failure;
}

function measureCommandCounter(
  tree: string,
  c: CommandCounter,
  opts: MeasureTreeOptions,
): Promise<Measured> {
  return runAsync(
    c.command,
    tree,
    c.format === "json" && opts.historical ? { RATCHET_HISTORICAL: "1" } : {},
  ).then((r) => interpretCommandResult(c, r, opts.parseBiome, opts.parseTsc));
}

function runLocalCounters(
  tree: string,
  counters: LocalCounter[],
  opts: MeasureTreeOptions,
  results: Map<string, Measured | Error>,
): void {
  if (counters.length === 0) return;
  const listed = opts.listedFiles(tree);
  const getListed = () => listed;
  const textCache: TextCache = new Map();
  for (const counter of counters) {
    try {
      results.set(
        counter.name,
        measureLocalCounter(
          tree,
          counter,
          opts.historical,
          getListed,
          textCache,
        ),
      );
    } catch (error) {
      if (!opts.catchErrors) throw error;
      results.set(
        counter.name,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }
}

/**
 * Measure all counters for `tree` concurrently (bounded pool for subprocess
 * counters, shared `git ls-files` and text cache for local file-lines/grep
 * counters). When `catchErrors` is true (used by `measureOwn`), per-counter
 * failures are stored as `Error` values instead of stopping the pool.
 */
export async function measureTreeAsync(
  tree: string,
  counters: Counter[],
  opts: MeasureTreeOptions,
): Promise<Map<string, Measured | Error>> {
  const results = new Map<string, Measured | Error>();
  const commandCounters = counters.filter(
    (c): c is CommandCounter =>
      c.format !== "file-lines" && c.format !== "grep",
  );
  const localCounters = counters.filter(
    (c): c is LocalCounter => c.format === "file-lines" || c.format === "grep",
  );
  const commandPool = runCommandPool(tree, commandCounters, opts, results);
  try {
    runLocalCounters(tree, localCounters, opts, results);
  } catch (error) {
    await commandPool.catch((poolErr) =>
      swallow(
        poolErr,
        "command pool failed while propagating local counter error",
      ),
    );
    throw error;
  }
  await commandPool;

  const ordered = new Map<string, Measured | Error>();
  for (const c of counters) {
    const value = results.get(c.name);
    if (value !== undefined) ordered.set(c.name, value);
  }
  return ordered;
}
