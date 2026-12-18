// Per-file test timing map helpers for balanced CI sharding (`bun test --timings`).
//
// Bun 1.4+ reads `{ "version": 1, "files": { "<path>": <ms> } }` to balance
// `--shard` across CI legs and start the slowest files first under `--parallel`.
// Bun fails the run if a passed `--timings` file is unreadable or malformed, so
// `scripts/test.ts` validates the environment's timing inputs here first and
// drops bad or missing files so CI always falls back to the default split. Full runs on `main` record each
// shard's durations to a separate output file (`JIG_TEST_TIMINGS_OUT`) and the
// `merge` subcommand combines them into one refreshed map per platform.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { cli, strictOptions } from "../lib/cli.ts";
import { isRecord } from "../lib/record.ts";
import { swallow } from "../plugin/shared/errors.ts";

/** Caller usage error for `scripts/test-timings.ts`. */
class UsageError extends Error {}

/** Per-file duration map in Bun's `--timings` v1 format. */
export interface TimingsMap {
  version: 1;
  files: Record<string, number>;
}

export type TimingsInspection =
  | { ok: true; map: TimingsMap }
  | { ok: false; missing: boolean; reason: string };

/** Parse a Bun v1 timings JSON string; returns null when malformed. */
export function parseTimings(raw: string): TimingsMap | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    swallow(error, "timings JSON could not be parsed; ignoring map");
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.files)) {
    return null;
  }
  const files: Record<string, number> = {};
  for (const [key, value] of Object.entries(parsed.files)) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      files[key] = Math.round(value);
    }
  }
  return { version: 1, files };
}

/** Check whether `path` is a readable Bun v1 timings file without throwing. */
export function inspectTimingsFile(path: string): TimingsInspection {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, missing: true, reason: "missing" };
    }
    return {
      ok: false,
      missing: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat.isFile()) {
    return { ok: false, missing: false, reason: "not a regular file" };
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error: unknown) {
    return {
      ok: false,
      missing: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const map = parseTimings(raw);
  if (!map) {
    return {
      ok: false,
      missing: false,
      reason:
        'invalid timings JSON (expected { "version": 1, "files": { ... } })',
    };
  }
  return { ok: true, map };
}

/**
 * Keep only timing files Bun can safely read, warning and dropping unreadable
 * or malformed files so the test run falls back to the default split instead
 * of failing. When `keepMissing` is true (in-place `--update-timings` creating
 * a new file), missing paths are retained.
 */
export function filterReadableTimings(
  paths: readonly string[],
  options: {
    keepMissing?: boolean;
    warn?: (message: string) => void;
  } = {},
): string[] {
  const kept: string[] = [];
  for (const path of paths) {
    const result = inspectTimingsFile(path);
    if (result.ok) {
      kept.push(path);
      continue;
    }
    if (result.missing) {
      if (options.keepMissing) kept.push(path);
      continue;
    }
    options.warn?.(
      `test timings: ignoring unreadable map ${path} (${result.reason}); falling back to default split`,
    );
  }
  return kept;
}

/**
 * Sort paths deterministically, comparing digit runs numerically so part names
 * with a larger shard, job or attempt index apply after smaller ones.
 */
const byPath = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { numeric: true });

/** Recursively collect `.json` files from the given files or directories, sorted deterministically. */
export function collectTimingPartFiles(
  inputs: readonly string[],
  warn?: (message: string) => void,
): string[] {
  const found: string[] = [];
  const walk = (target: string): void => {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(target);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        swallow(error, `timing part path ${target} does not exist; skipping`);
        return;
      }
      warn?.(
        `test timings: could not inspect ${target} (${error instanceof Error ? error.message : String(error)}); skipping`,
      );
      return;
    }
    if (stat.isFile()) {
      if (target.endsWith(".json")) found.push(target);
      return;
    }
    if (!stat.isDirectory()) return;
    let entries: string[];
    try {
      entries = readdirSync(target).sort(byPath);
    } catch (error: unknown) {
      warn?.(
        `test timings: could not read directory ${target} (${error instanceof Error ? error.message : String(error)}); skipping`,
      );
      return;
    }
    for (const entry of entries) walk(join(target, entry));
  };
  for (const input of inputs) walk(input);
  return found.sort(byPath);
}

/** Sort a timing map's files by descending duration, tie-breaking by path. */
export function sortTimingsMap(
  entries: Iterable<[string, number]>,
): TimingsMap {
  const sorted = [...entries].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const files: Record<string, number> = {};
  for (const [path, ms] of sorted) files[path] = ms;
  return { version: 1, files };
}

export interface MergeResult {
  map: TimingsMap;
  partsRead: number;
  updated: number;
  carriedOver: number;
  pruned: number;
}

function loadBaseTimings(
  basePath: string | undefined,
  merged: Map<string, number>,
  warn?: (message: string) => void,
): void {
  if (!basePath) return;
  const base = inspectTimingsFile(basePath);
  if (base.ok) {
    for (const [key, ms] of Object.entries(base.map.files)) {
      merged.set(key, ms);
    }
    return;
  }
  if (!base.missing) {
    warn?.(
      `test timings: ignoring unreadable base map ${basePath} (${base.reason})`,
    );
  }
}

function applyTimingParts(
  inputs: readonly string[],
  merged: Map<string, number>,
  updatedKeys: Set<string>,
  warn?: (message: string) => void,
): number {
  let partsRead = 0;
  for (const part of collectTimingPartFiles(inputs, warn)) {
    const inspected = inspectTimingsFile(part);
    if (!inspected.ok) {
      warn?.(
        `test timings: skipping unreadable part ${part} (${inspected.reason})`,
      );
      continue;
    }
    partsRead++;
    for (const [key, ms] of Object.entries(inspected.map.files)) {
      merged.set(key, ms);
      updatedKeys.add(key);
    }
  }
  return partsRead;
}

function pruneMissingFiles(
  repoRoot: string | undefined,
  merged: Map<string, number>,
  updatedKeys: Set<string>,
): number {
  if (!repoRoot) return 0;
  let pruned = 0;
  for (const key of [...merged.keys()]) {
    if (existsSync(join(repoRoot, key))) continue;
    merged.delete(key);
    updatedKeys.delete(key);
    pruned++;
  }
  return pruned;
}

/**
 * Merge shard timing parts onto an optional previous map. Every fresh
 * measurement overwrites the older value for that file, including a fast file
 * that Bun rounds down to `0`; files not measured in this run are carried
 * over from `base` unless `repoRoot` shows they no longer exist.
 */
export function mergeTimings(options: {
  base?: string | undefined;
  inputs: readonly string[];
  repoRoot?: string | undefined;
  warn?: ((message: string) => void) | undefined;
}): MergeResult {
  const merged = new Map<string, number>();
  const updatedKeys = new Set<string>();
  loadBaseTimings(options.base, merged, options.warn);
  const partsRead = applyTimingParts(
    options.inputs,
    merged,
    updatedKeys,
    options.warn,
  );
  const pruned = pruneMissingFiles(options.repoRoot, merged, updatedKeys);
  const carriedOver = merged.size - updatedKeys.size;
  return {
    map: sortTimingsMap(merged.entries()),
    partsRead,
    updated: updatedKeys.size,
    carriedOver,
    pruned,
  };
}

/** Write a timing map atomically so no reader observes a partial file. */
export function writeTimingsAtomic(path: string, map: TimingsMap): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(map, null, 2)}\n`);
  renameSync(temp, path);
}

const USAGE =
  "usage: bun scripts/test-timings.ts merge --out <file> [--base <file>] [--repo <dir>] [--github-output] <input...>";

function runMerge(argv: string[]): number {
  const { values, positionals } = strictOptions(
    {
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: "string" },
        base: { type: "string" },
        repo: { type: "string" },
        "github-output": { type: "boolean", default: false },
      },
    },
    USAGE,
  );
  const out = values.out?.trim();
  if (!out) throw new UsageError(`--out is required\n${USAGE}`);
  if (!positionals.length)
    throw new UsageError(`at least one input is required\n${USAGE}`);
  const result = mergeTimings({
    base: values.base?.trim() || undefined,
    inputs: positionals,
    repoRoot: values.repo?.trim() || undefined,
    warn: (message) => console.error(message),
  });
  const total = Object.keys(result.map.files).length;
  const outputPath = values["github-output"]
    ? process.env.GITHUB_OUTPUT
    : undefined;
  if (result.partsRead === 0 || total === 0) {
    console.log("test-timings: no fresh timing parts found; skipping write");
    if (outputPath) appendFileSync(outputPath, "ready=false\n");
    return 0;
  }
  writeTimingsAtomic(out, result.map);
  console.log(
    `test-timings: merged ${result.partsRead} part(s) into ${total} file(s) (${result.updated} measured, ${result.carriedOver} carried over, ${result.pruned} pruned) -> ${out}`,
  );
  if (outputPath) appendFileSync(outputPath, "ready=true\n");
  return 0;
}

if (import.meta.main) {
  cli(() => {
    const [subcommand, ...rest] = process.argv.slice(2);
    if (subcommand === "merge") return runMerge(rest);
    throw new UsageError(
      `unknown subcommand: ${subcommand ?? "(none)"}\n${USAGE}`,
    );
  });
}
