// Fast-path and concurrent measurement helpers for ratchet.ts:
// - short-circuit when mergeBase === HEAD and the working tree is clean;
// - detect whether any tracked config or support path changed since mergeBase
//   so measureOwn can be skipped when copyHeadConfiguration would be a no-op;
// - share one file listing and file-text cache across file-lines/grep counters;
// - run subprocess counters concurrently with bounded concurrency and optional
//   HEAD output cache reuse from an outer gate runner.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../plugin/shared/guards.ts";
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

export const HEAD_CACHE_ENV = "JIG_RATCHET_HEAD_CACHE";
export const EXPORT_HEAD_ENV = "JIG_RATCHET_EXPORT_HEAD";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface HeadCacheEntry {
  format: Counter["format"];
  command: string[];
  code: number;
  stdout: string;
  stderr?: string;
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

/** Run `cmd` asynchronously in `cwd`, keeping node_modules/.bin first on PATH. */
export async function runAsync(
  cmd: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<CommandResult> {
  const [name = "", ...args] = cmd;
  const child = Bun.spawn([resolveBin(name, cwd), ...args], {
    cwd,
    env: { ...cleanEnv(), ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

function isInsideRoot(root: string, filePath: string): boolean {
  const rel = relative(resolve(root), resolve(filePath));
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep);
}

/**
 * True when HEAD equals `mergeBase`, no merge is in progress, the working tree
 * has no tracked or untracked changes, and the wiring config lives inside `root`.
 * In that state the working tree is byte-for-byte identical to `mergeBase`.
 */
export function canShortCircuitSameTree(
  root: string,
  mergeBase: string,
  configPath: string,
  git: GitQueryFn,
): boolean {
  if (!isInsideRoot(root, configPath)) return false;
  if (git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], root) !== undefined)
    return false;
  const head = git(["rev-parse", "HEAD"], root);
  if (head !== mergeBase) return false;
  const status = git(
    ["status", "--porcelain", "--untracked-files=normal"],
    root,
  );
  return status === "";
}

/** Give `tree` the head's configuration and support files. */
export function copyHeadConfiguration(
  root: string,
  tree: string,
  config: RatchetConfig,
): void {
  const paths = [
    ...config.configs.map((c) => c.path),
    ...(config.support ?? []),
  ];
  for (const p of paths) {
    rmSync(join(tree, p), { recursive: true, force: true });
    if (!existsSync(join(root, p))) continue;
    mkdirSync(dirname(join(tree, p)), { recursive: true });
    cpSync(join(root, p), join(tree, p), { recursive: true });
  }
}

/**
 * True when any path copied by `copyHeadConfiguration` (`configs` or `support`)
 * differs between `mergeBase` and the working tree, or has an untracked file
 * under it. Fails closed (`true`) when git cannot answer.
 */
export function configOrSupportChanged(
  root: string,
  mergeBase: string,
  config: RatchetConfig,
  git: GitQueryFn,
): boolean {
  const paths = [
    ...config.configs.map((c) => c.path),
    ...(config.support ?? []),
  ];
  if (paths.length === 0) return false;
  const diff = git(["diff", "--name-only", mergeBase, "--", ...paths], root);
  if (diff === undefined || diff !== "") return true;
  const untracked = git(
    ["ls-files", "--others", "--exclude-standard", "--", ...paths],
    root,
  );
  return untracked === undefined || untracked !== "";
}

/**
 * Counters that `measureOwn` needs to run when configs or support files
 * changed. `grep` findings are ignored by `measuredLoosenings`, and
 * `file-lines` depends only on the ratchet wiring itself (checked by
 * `wiringLoosenings`), never on config or support files.
 */
export function ownMeasurementCounters(counters: Counter[]): Counter[] {
  return counters.filter(
    (c) => c.format !== "grep" && c.format !== "file-lines",
  );
}

function readCachedCommand(
  cacheDir: string | undefined,
  counter: Extract<Counter, { command: string[] }>,
): CommandResult | null {
  if (!cacheDir) return null;
  const file = join(cacheDir, `${counter.name}.json`);
  if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.format !== counter.format ||
      typeof parsed.stdout !== "string" ||
      typeof parsed.code !== "number" ||
      JSON.stringify(parsed.command) !== JSON.stringify(counter.command)
    ) {
      return null;
    }
    return {
      code: parsed.code,
      stdout: parsed.stdout,
      stderr: typeof parsed.stderr === "string" ? parsed.stderr : "",
    };
  } catch (error) {
    swallow(
      error,
      "unreadable ratchet head cache entry; falling back to direct measurement",
    );
    return null;
  }
}

export function interpretCommandResult(
  c: Extract<Counter, { command: string[] }>,
  r: CommandResult,
  parseBiome: ParseBiomeFn,
  parseTsc: ParseTscFn,
): Measured {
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

function cachedReadable(
  tree: string,
  file: string,
  cache: Map<string, string>,
): string {
  const existing = cache.get(file);
  if (existing !== undefined) return existing;
  const text = readable(tree, file) ?? "";
  cache.set(file, text);
  return text;
}

export function grepCountsWithCache(
  tree: string,
  listed: string[],
  patterns: Record<string, string>,
  files: string | undefined,
  textCache: Map<string, string>,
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
    const text = cachedReadable(tree, file, textCache);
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
  textCache: Map<string, string>,
): Measured {
  if (c.format === "file-lines") {
    const counts = fileLineCounts(tree, getListed(), c, historical);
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

function exportCommandResult(
  exportDir: string | undefined,
  c: Extract<Counter, { command: string[] }>,
  r: CommandResult,
): void {
  if (!exportDir) return;
  const target = join(exportDir, `${c.name}.json`);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(
      tmp,
      JSON.stringify({
        format: c.format,
        command: c.command,
        code: r.code,
        stdout: r.stdout,
        stderr: r.stderr,
      }),
    );
    renameSync(tmp, target);
  } catch (error) {
    swallow(error, "could not export ratchet head counter result");
  }
}

async function measureCommandCounter(
  tree: string,
  c: Extract<Counter, { command: string[] }>,
  historical: boolean,
  headCacheDir: string | undefined,
  exportHeadDir: string | undefined,
  parseBiome: ParseBiomeFn,
  parseTsc: ParseTscFn,
): Promise<Measured> {
  const cached = historical ? null : readCachedCommand(headCacheDir, c);
  const result =
    cached ??
    (await runAsync(
      c.command,
      tree,
      c.format === "json" && historical ? { RATCHET_HISTORICAL: "1" } : {},
    ));
  if (!historical) exportCommandResult(exportHeadDir, c, result);
  return interpretCommandResult(c, result, parseBiome, parseTsc);
}

interface MeasureTreeOptions {
  historical: boolean;
  catchErrors: boolean;
  headCacheDir?: string | undefined;
  exportHeadDir?: string | undefined;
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
  const worker = async (): Promise<void> => {
    while (nextIndex < counters.length) {
      const counter = counters[nextIndex++] as CommandCounter;
      try {
        results.set(
          counter.name,
          await measureCommandCounter(
            tree,
            counter,
            opts.historical,
            opts.headCacheDir,
            opts.exportHeadDir,
            opts.parseBiome,
            opts.parseTsc,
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
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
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
  const textCache = new Map<string, string>();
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
 * failures are stored as `Error` values instead of throwing.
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
