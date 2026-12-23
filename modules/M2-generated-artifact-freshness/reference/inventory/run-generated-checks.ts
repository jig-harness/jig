#!/usr/bin/env bun
// Generated-file inventory runner (module M2): every declared check, one step.
//
// The problem it closes. A derived file's drift check protects the file only
// while CI runs it, and when that wiring is one hand-added CI step per
// generator, the next generator ships with a check nobody wired: green until
// its artifact rots. This runner reads one inventory, in which every derived
// file is declared once (its outputs, its source, its regenerate command and
// its check), and runs every declared check. Adding a generator means adding
// an entry, never a workflow step, and an entry without a check does not
// parse.
//
// Input. One YAML file, in either form:
//   * a standalone inventory: `generated:` is a list of entries;
//   * a change-area catalog (module M3): `areas:` is a map, and an area's
//     optional `generated:` is a list of the same entries, which it owns.
// An entry has `outputs` (committed files; a `.generated-tree` output
// includes every repository file in its directory), `source`
// (globs of the files whose change calls for a regeneration, each matching a
// repository file), `command` (regenerates the outputs), `check` (exits 0
// when the outputs are fresh, 1 when stale) and optionally `notes`.
//
// Before running anything it checks what it can: each output is a
// repository-relative path to a file, declared once however it is spelled
// (`out/a.txt`, `./out/a.txt` and `out/../out/a.txt` are one file), each
// source glob matches a repository file (git's view
// of the current directory; a walk outside a checkout) and, in catalog form,
// each output is matched by its own area's `paths`, so a hand-edit to the
// output selects the area that checks it. Each problem is a finding.
//
// Running. Every distinct check command runs once, in order, through Bun's
// shell from the current directory, its output shown, each in a process of
// its own with a deadline (`$JIG_COMMAND_TIMEOUT_SEC`, 30 minutes unset);
// every check runs whatever the earlier ones did, and each result is
// reported. Exit 0 passed; exit 1 found the outputs stale, a finding whose
// fix is the entry's command, unless the shell reported it found no such
// command; a command the shell cannot parse could not start; any other exit,
// a killed or timed-out check included, could not decide. A caller that
// imports the runner may pass a filter, which runs only the checks it keeps
// (every declaration is still checked), and a wrapper for the command each
// check spawns; the command line takes neither.
//
// Exit codes: 0 every check passed and the inventory is sound; 1 a check
// found stale outputs or the inventory has a finding; 2 the inventory cannot
// be read, declares nothing, is malformed, or a check could not start or
// decide.
//
// Usage: run-generated-checks.ts [--list] <inventory.yaml>
import { existsSync, realpathSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { runShell } from "../../../../lib/bounded-shell.ts";
import { cli } from "../../../../lib/cli.ts";
import { readRegularFile, repoFiles } from "../../../../lib/files.ts";
import {
  couldNotCheck,
  type Finding,
  repoPath,
  reportFindings,
} from "../../../../lib/findings.ts";
import { isRecord } from "../../../../lib/record.ts";
import { load as loadYaml } from "../../../../lib/vendor/js-yaml.mjs";

/** An argument or an inventory this runner was given that it cannot use. */
export class InputError extends Error {}

const usage = "usage: run-generated-checks.ts [--list] <inventory.yaml>";
const RULE = "generated-files";

export interface GeneratedEntry {
  /** The committed files, with `.generated-tree` declaring its output directory. */
  outputs: string[];
  /** Globs of the files whose change calls for a regeneration. */
  source: string[];
  /** The command that regenerates the outputs. */
  command: string;
  /** The command that exits 0 when the outputs are fresh and 1 when stale. */
  check: string;
  /**
   * The check may run concurrently with other checks. Only declare it for a
   * check that writes no shared state and whose result does not depend on
   * another check running first; every other check runs alone, in order.
   */
  parallel?: boolean | undefined;
  notes?: string | undefined;
  /** Where the inventory declares it: `generated[1]`, `areas.docs.generated[0]`. */
  where: string;
  /** In catalog form, the owning area's `paths` globs. */
  ownerPaths?: string[] | undefined;
}

const FIELDS = ["outputs", "source", "command", "check", "parallel", "notes"];

const isPathList = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((x) => typeof x === "string" && x.trim() !== "");
const isCommand = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

/** What is wrong with one inventory entry; empty when it has the shape. */
export function entryProblems(value: unknown, where: string): string[] {
  if (!isRecord(value)) return [`${where}: not a mapping`];
  const problems = Object.keys(value)
    .filter((key) => !FIELDS.includes(key))
    .map((key) => `${where}: unknown field \`${key}\``);
  for (const field of ["outputs", "source"])
    if (!isPathList(value[field]))
      problems.push(`${where}.${field}: must list at least one path`);
  for (const field of ["command", "check"])
    if (!isCommand(value[field]))
      problems.push(`${where}.${field}: must be a command`);
  if (value.notes !== undefined && typeof value.notes !== "string")
    problems.push(`${where}.notes: not text`);
  if (value.parallel !== undefined && typeof value.parallel !== "boolean")
    problems.push(`${where}.parallel: must be true or false`);
  return problems;
}

/** The problems of a `generated:` list and of each entry in it. */
export function generatedListProblems(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) return [`${where}: must be a list of entries`];
  return value.flatMap((entry, i) => entryProblems(entry, `${where}[${i}]`));
}

/** An entry whose shape `entryProblems` has passed. */
function toEntry(
  value: unknown,
  where: string,
  ownerPaths?: string[],
): GeneratedEntry {
  const entry = value as Record<string, unknown>;
  return {
    outputs: entry.outputs as string[],
    source: entry.source as string[],
    command: (entry.command as string).trim(),
    check: (entry.check as string).trim(),
    parallel: entry.parallel === true,
    notes: typeof entry.notes === "string" ? entry.notes : undefined,
    where,
    ownerPaths,
  };
}

function standalone(doc: Record<string, unknown>): GeneratedEntry[] {
  const problems = Object.keys(doc)
    .filter((key) => key !== "generated")
    .map((key) => `unknown top-level field \`${key}\``);
  problems.push(...generatedListProblems(doc.generated, "generated"));
  if (problems.length) throw new InputError(problems.join("\n"));
  const list = doc.generated as unknown[];
  if (!list.length)
    throw new InputError("`generated:` declares no derived file");
  return list.map((entry, i) => toEntry(entry, `generated[${i}]`));
}

function catalog(doc: Record<string, unknown>): GeneratedEntry[] {
  const problems: string[] = [];
  const entries: GeneratedEntry[] = [];
  for (const [id, area] of Object.entries(doc.areas as object)) {
    if (!isRecord(area)) {
      problems.push(`areas.${id}: not a mapping`);
      continue;
    }
    if (area.generated === undefined) continue;
    const where = `areas.${id}.generated`;
    const own = generatedListProblems(area.generated, where);
    if (!isPathList(area.paths))
      own.push(`areas.${id}.paths: must list at least one glob`);
    if (own.length) {
      problems.push(...own);
      continue;
    }
    const paths = area.paths as string[];
    for (const [i, entry] of (area.generated as unknown[]).entries())
      entries.push(toEntry(entry, `${where}[${i}]`, paths));
  }
  if (problems.length) throw new InputError(problems.join("\n"));
  if (!entries.length)
    throw new InputError(
      "no area of the catalog declares a `generated:` entry",
    );
  return entries;
}

/**
 * The entries of a parsed inventory, in either form. Throws, naming every
 * problem, when the document is neither form, an entry is malformed, or
 * nothing is declared: an inventory the runner cannot read never passes.
 */
export function parseInventory(doc: unknown): GeneratedEntry[] {
  if (!isRecord(doc))
    throw new InputError(
      "the inventory is not a mapping with a `generated:` list or an `areas:` map",
    );
  if (Array.isArray(doc.generated)) return standalone(doc);
  if (isRecord(doc.areas)) return catalog(doc);
  throw new InputError(
    "the inventory has neither a `generated:` list nor an `areas:` map",
  );
}

const slashes = (path: string) => path.replaceAll("\\", "/");
const isFile = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const matches = (glob: string, file: string) => new Bun.Glob(glob).match(file);
/** The path a link resolves to, or `undefined` when nothing is there to resolve. */
const realPath = (path: string) =>
  existsSync(path) ? realpathSync(path) : undefined;
/** Whether a resolved path lies outside the repository's own resolved root. */
const outside = (root: string, real: string) => {
  const inside = relative(realPath(root) ?? resolve(root), real);
  return inside.split(sep)[0] === ".." || isAbsolute(inside);
};

/** Why a declared output does not lie inside the repository, as written or once resolved. */
function placementProblem(
  output: string,
  path: string,
  real: string | undefined,
  root: string,
): [problem: string, remedy: string] | undefined {
  if (isAbsolute(output) || posix.isAbsolute(path) || path.startsWith("../"))
    return [
      `is not a path inside the repository`,
      "declare it relative to the repository root",
    ];
  // A link before a `..` decides which directory it climbs out of, and
  // collapsing it lexically would name a different file than the filesystem.
  if (slashes(output).split("/").includes(".."))
    return [
      "climbs with `..`, which a link before it can redirect",
      "declare the path without `..`",
    ];
  if (real !== undefined && outside(root, real))
    return [
      `resolves to \`${real}\`, outside the repository`,
      "declare the file the link points at, inside the repository",
    ];
  return undefined;
}

/**
 * What is wrong with one declared output. `declared` maps each output's
 * identity, the real path a link resolves to or else its normalized
 * spelling, to the first entry that declared it.
 */
function outputProblems(
  entry: GeneratedEntry,
  output: string,
  declared: Map<string, string>,
  root: string,
): [problem: string, remedy: string][] {
  const problems: [string, string][] = [];
  const path = posix.normalize(slashes(output));
  const real = isAbsolute(output) ? undefined : realPath(resolve(root, path));
  const placement = placementProblem(output, path, real, root);
  if (placement)
    return [
      [`${entry.where}: output \`${output}\` ${placement[0]}`, placement[1]],
    ];
  const identity = real ?? path;
  const first = declared.get(identity);
  if (first === undefined) declared.set(identity, entry.where);
  else
    problems.push([
      `${entry.where}: output \`${output}\` is already declared by ${first}`,
      "declare each derived file once",
    ]);
  if (!isFile(resolve(root, output)))
    problems.push([
      `${entry.where}: output \`${output}\` is not a file`,
      `run \`${entry.command}\` and commit the result, or drop the output`,
    ]);
  if (entry.ownerPaths && !entry.ownerPaths.some((g) => matches(g, path)))
    problems.push([
      `${entry.where}: output \`${output}\` is matched by none of its area's \`paths\``,
      "add it to the area's paths, so an edit to it selects the area that checks it",
    ]);
  return problems;
}

/** The directory declared by a generated-tree marker, if this is one. */
export function generatedTreeDirectory(output: string): string | undefined {
  const path = slashes(output);
  if (
    !path.endsWith("/.generated-tree") ||
    isAbsolute(output) ||
    posix.isAbsolute(path) ||
    path.split("/").includes("..")
  )
    return undefined;
  return posix.dirname(posix.normalize(path));
}

/** Include the marker even if it is missing, so validation reports it. */
function expandOutputs(outputs: string[], files: string[]): string[] {
  return outputs.flatMap((output) => {
    const directory = generatedTreeDirectory(output);
    if (directory === undefined) return [output];
    const marker = posix.normalize(slashes(output));
    return [
      output,
      ...files.filter(
        (file) => file.startsWith(`${directory}/`) && file !== marker,
      ),
    ];
  });
}

/**
 * The inventory's own findings: each output a file and declared once, each
 * source glob matching a repository file, and in catalog form each output
 * matched by its area's `paths`. `inventory` is the path findings name.
 */
export function inventoryFindings(
  entries: GeneratedEntry[],
  root: string,
  inventory: string,
  files = repoFiles(root).map(slashes),
): Finding[] {
  const findings: Finding[] = [];
  const finding = (problem: string, remedy: string) =>
    findings.push({ rule: RULE, file: inventory, problem, remedy });
  const declared = new Map<string, string>();
  for (const entry of entries) {
    for (const output of expandOutputs(entry.outputs, files))
      for (const [problem, remedy] of outputProblems(
        entry,
        output,
        declared,
        root,
      ))
        finding(problem, remedy);
    for (const glob of entry.source)
      if (!files.some((file) => matches(glob, file)))
        finding(
          `${entry.where}: source \`${glob}\` matches no repository file`,
          "fix the glob, or drop it",
        );
  }
  return findings;
}

export type Outcome = "passed" | "stale" | "cannot-start" | "undecided";

/** Bun's shell reports a command it found nowhere on this line of stderr. */
const NOT_FOUND = /^bun: command not found: /m;

/**
 * How a check's exit reads: 0 passed; 1 stale, unless the shell reported it
 * found no such command; anything else, a killed check included, could not
 * decide. A check that starts and exits 1 reads as stale whatever its
 * reason. A check whose output was cut off did not report all of it either,
 * so its exit cannot be read as its verdict.
 */
export function outcomeOf(
  exitCode: number,
  stderr: string,
  { cannotParse = false, timedOut = false, incomplete = false } = {},
): Outcome {
  if (cannotParse) return "cannot-start";
  if (timedOut || incomplete) return "undecided";
  if (exitCode === 0) return "passed";
  if (NOT_FOUND.test(stderr)) return "cannot-start";
  return exitCode === 1 ? "stale" : "undecided";
}

function describe(result: Omit<CheckResult, "check" | "entries">): string {
  if (result.outcome === "passed") return "passed";
  if (result.outcome === "stale") return "stale (exit 1)";
  if (result.outcome === "cannot-start")
    return `could not start (${result.reason ?? "the shell found no such command"})`;
  return `could not decide (${result.reason ?? `exit ${result.exitCode}`})`;
}

export interface CheckResult {
  check: string;
  /** The selected entries that declare this check. */
  entries: GeneratedEntry[];
  exitCode: number;
  outcome: Outcome;
  /** Why a check could not start or decide, when its exit code does not say. */
  reason?: string | undefined;
}

interface ExecutedCheck {
  result: Omit<CheckResult, "check" | "entries">;
  stdout: string;
  stderr: string;
  /** The retained output is only its tail, the early bytes lost. */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/** Prefer the command's timeout or parse failure over secondary failures. */
function checkReason(
  result: Awaited<ReturnType<typeof runShell>>,
  cleanup: string | undefined,
): string | undefined {
  if (result.timedOut) return "timed out";
  if (result.cannotParse) return "the shell cannot parse it";
  if (cleanup !== undefined) return cleanup;
  if (result.incomplete) return "its output was cut off before it ended";
  return undefined;
}

/** One check's result; an error starting it is a result, not an exception. */
async function runCheck(
  check: string,
  cwd: string,
  echo: boolean,
): Promise<ExecutedCheck> {
  try {
    const result = await runShell(check, { cwd, echo });
    const outcome = outcomeOf(result.exitCode, result.stderr, result);
    const cleanup =
      result.cleanupError === undefined
        ? undefined
        : `process tree cleanup failed: ${result.cleanupError}`;
    const reason = checkReason(result, cleanup);
    const liveDiagnostic = cleanup === undefined ? "" : `${cleanup}\n`;
    return {
      result: { exitCode: result.exitCode, outcome, reason },
      stdout: echo ? "" : result.stdout,
      // The live stream has already shown the command's output, but the
      // cleanup diagnostic is appended to the shell result after it ends.
      stderr: echo ? liveDiagnostic : result.stderr,
      stdoutTruncated: !echo && result.stdoutTruncated,
      stderrTruncated: !echo && result.stderrTruncated,
    };
  } catch (error) {
    return cannotStart(error);
  }
}

/** The result of a check that never started, for the reason `error` gives. */
function cannotStart(error: unknown): ExecutedCheck {
  return {
    result: {
      exitCode: -1,
      outcome: "cannot-start",
      reason: error instanceof Error ? error.message : String(error),
    },
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function flushBufferedOutput(executed: ExecutedCheck): void {
  if (executed.stdout) process.stdout.write(executed.stdout);
  if (executed.stdoutTruncated)
    process.stdout.write(
      "\n  (output truncated: only the last 64 KiB of stdout is shown)\n",
    );
  if (executed.stderr) process.stderr.write(executed.stderr);
  if (executed.stderrTruncated)
    process.stderr.write(
      "\n  (output truncated: only the last 64 KiB of stderr is shown)\n",
    );
}

interface CheckItem {
  check: string;
  /** Every entry that declares this check, in declaration order. */
  entries: GeneratedEntry[];
  /** Position among the checks this run executes, for `[i/n]`. */
  index: number;
}

/** A check runs concurrently only when every entry declaring it opted in. */
function parallelCheck(item: CheckItem): boolean {
  return item.entries.every((entry) => entry.parallel === true);
}

/**
 * Run every distinct check once from `cwd`. A check whose every entry
 * declares `parallel: true` runs concurrently with its adjacent such checks;
 * every other check runs alone, in declaration order, showing its output as
 * it runs. Either way the output and verdict print in declaration order, and
 * every check runs whatever the earlier ones did, a check that cannot start
 * or times out included, so one run reports every stale artifact.
 */
export interface RunChecksOptions {
  /** Shared concurrency slot limiter (e.g. from scripts/gates-runner.ts). */
  withSlot?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
  /**
   * Maximum concurrent parallel checks when `withSlot` is absent.
   * Must be finite and at least 1. Fractions are rounded down.
   */
  maxConcurrency?: number | undefined;
  /**
   * When set, run only the checks with at least one entry it keeps; the
   * declarations are still checked for every entry.
   */
  filter?: ((entry: GeneratedEntry) => boolean) | undefined;
  /**
   * When set, the command spawned for a check (a wrapper that observes it,
   * say); results and findings still name the check as declared.
   */
  spawnCommand?: ((check: string) => string) | undefined;
}

export async function runChecks(
  entries: GeneratedEntry[],
  cwd: string,
  options: RunChecksOptions = {},
): Promise<CheckResult[]> {
  const limit = options.maxConcurrency ?? 4;
  if (!Number.isFinite(limit) || limit < 1)
    throw new InputError(
      `maxConcurrency must be a finite number at least 1, not ${limit}`,
    );
  const byCheck = new Map<string, GeneratedEntry[]>();
  for (const entry of entries)
    byCheck.set(entry.check, [...(byCheck.get(entry.check) ?? []), entry]);
  const filter = options.filter;
  const items: CheckItem[] = [...byCheck.entries()]
    .filter(([, group]) => filter === undefined || group.some(filter))
    .map(([check, groupEntries], index) => ({
      check,
      entries: groupEntries,
      index,
    }));
  const total = items.length;
  const concurrency = Math.max(
    1,
    Math.min(Math.floor(limit), availableParallelism(), total || 1),
  );
  // The wrapper is applied inside the per-check boundary: one that throws
  // for a check is that check's `cannot-start`, and the others still run.
  const attempt = (check: string, echo: boolean): Promise<ExecutedCheck> => {
    let command: string;
    try {
      command = options.spawnCommand ? options.spawnCommand(check) : check;
    } catch (error) {
      return Promise.resolve(cannotStart(error));
    }
    return runCheck(command, cwd, echo);
  };
  const run = async (check: string, echo: boolean): Promise<ExecutedCheck> => {
    try {
      return options.withSlot
        ? await options.withSlot(() => attempt(check, echo))
        : await attempt(check, echo);
    } catch (error) {
      // A limiter that refuses a slot is this check's cannot-start, so the
      // completed checks are still reported and the later ones still run.
      return cannotStart(error);
    }
  };
  const results: CheckResult[] = [];
  const heading = (item: CheckItem) =>
    console.log(`[${item.index + 1}/${total}] ${item.check}`);
  const record = (item: CheckItem, executed: ExecutedCheck) => {
    results.push({
      check: item.check,
      entries: item.entries,
      ...executed.result,
    });
  };

  let batch: CheckItem[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const running = batch;
    batch = [];
    const completed = new Array<ExecutedCheck | undefined>(running.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < running.length) {
        const i = next++;
        completed[i] = await run((running[i] as CheckItem).check, false);
      }
    };
    const workers = options.withSlot
      ? running.length
      : Math.min(concurrency, running.length);
    await Promise.all(Array.from({ length: workers }, worker));
    for (let i = 0; i < running.length; i++) {
      const item = running[i] as CheckItem;
      const executed = completed[i] as ExecutedCheck;
      heading(item);
      flushBufferedOutput(executed);
      console.log(`  ${describe(executed.result)}`);
      record(item, executed);
    }
  };

  for (const item of items) {
    if ((options.withSlot || concurrency > 1) && parallelCheck(item)) {
      batch.push(item);
      continue;
    }
    await flush();
    heading(item);
    const executed = await run(item.check, true);
    flushBufferedOutput(executed);
    console.log(`  ${describe(executed.result)}`);
    record(item, executed);
  }
  await flush();
  return results;
}

/** How many distinct checks `entries` declare. */
function byCheckCount(entries: GeneratedEntry[]): number {
  return new Set(entries.map((entry) => entry.check)).size;
}

function listEntry(entry: GeneratedEntry): string {
  return [
    `${entry.where}: ${entry.outputs.join(", ")}`,
    `  source: ${entry.source.join(", ")}`,
    `  command: ${entry.command}`,
    `  check: ${entry.check}`,
    ...(entry.parallel ? ["  parallel: true"] : []),
    ...(entry.notes ? [`  notes: ${entry.notes}`] : []),
  ].join("\n");
}

function parseArgs(args: string[]): { list: boolean; path: string } {
  let list = false;
  let path: string | undefined;
  for (const arg of args) {
    if (arg === "--list") list = true;
    else if (arg.startsWith("--"))
      throw new InputError(`unknown option ${arg}\n${usage}`);
    else if (path !== undefined)
      throw new InputError(`more than one inventory\n${usage}`);
    else path = arg;
  }
  if (path === undefined) throw new InputError(usage);
  return { list, path };
}

export interface MainOptions extends RunChecksOptions {
  cwd?: string | undefined;
}

function staleFindings(results: CheckResult[]): Finding[] {
  const out: Finding[] = [];
  for (const result of results)
    if (result.outcome === "stale")
      for (const entry of result.entries)
        out.push({
          rule: RULE,
          file: entry.outputs[0],
          problem: `stale: \`${result.check}\` exited 1 for ${entry.outputs.join(", ")}`,
          remedy: `run \`${entry.command}\` and commit the result`,
        });
  return out;
}

function summarizeRun(
  results: CheckResult[],
  findings: Finding[],
  totalEntries: number,
  declaredOutputs: number,
): number {
  const undecided = results.filter(
    (r) => r.outcome === "cannot-start" || r.outcome === "undecided",
  );
  if (undecided.length)
    return couldNotCheck(
      RULE,
      `${undecided.length} of ${results.length} check(s) could not decide: ${undecided
        .map((r) => `\`${r.check}\` ${describe(r)}`)
        .join("; ")}`,
    );
  if (findings.length) {
    console.error(
      `${RULE}: ${findings.length} finding(s) over ${results.length} check(s) and ${declaredOutputs} declared output(s)`,
    );
    return 1;
  }
  const noun = totalEntries === 1 ? "entry" : "entries";
  console.log(
    `${RULE}: OK — ${results.length} check(s) passed for ${declaredOutputs} declared output(s) in ${totalEntries} ${noun}`,
  );
  return 0;
}

/** The runner; `cwd` is the root the commands run from and paths resolve against. */
export async function main(
  args: string[],
  {
    cwd = process.cwd(),
    withSlot,
    maxConcurrency,
    filter,
    spawnCommand,
  }: MainOptions = {},
): Promise<number> {
  const charge = <T>(fn: () => T): Promise<T> =>
    withSlot ? withSlot(async () => fn()) : Promise.resolve().then(fn);
  const { list, path } = parseArgs(args);
  const inventory = resolve(cwd, path);
  if (list) {
    const entries = await charge(() =>
      parseInventory(loadYaml(readRegularFile(inventory))),
    );
    for (const entry of entries) console.log(listEntry(entry));
    return 0;
  }
  const loaded = await charge(() => {
    const entries = parseInventory(loadYaml(readRegularFile(inventory)));
    const files = repoFiles(cwd).map(slashes);
    return {
      entries: entries.map((entry) => ({
        ...entry,
        outputs: expandOutputs(entry.outputs, files),
      })),
      findings: inventoryFindings(
        entries,
        cwd,
        repoPath(cwd, inventory),
        files,
      ),
    };
  });
  const { entries, findings } = loaded;
  const results = await runChecks(entries, cwd, {
    withSlot,
    maxConcurrency,
    filter,
    spawnCommand,
  });
  const declaredOutputs = await charge(() => {
    findings.push(...staleFindings(results));
    reportFindings(findings);
    // What the run's freshness checks cover, not what the inventory declares:
    // a caller's filter leaves some checks out.
    return results
      .flatMap((r) => r.entries)
      .reduce((n, entry) => n + entry.outputs.length, 0);
  });
  if (filter !== undefined && results.length < byCheckCount(entries))
    console.log(
      `${RULE}: ${results.length} of ${byCheckCount(entries)} check(s) run; the caller's filter left out the others, whose outputs this run did not check`,
    );
  return summarizeRun(
    results,
    findings,
    results.reduce((n, r) => n + r.entries.length, 0),
    declaredOutputs,
  );
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
