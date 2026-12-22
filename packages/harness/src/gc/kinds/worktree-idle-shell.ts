/**
 * Whether the processes an `lsof +D` run lists over a worktree are idle Orca
 * login shells, which hold nothing for gc. Every reading this module cannot
 * settle leaves the processes holders.
 */
import { realpathSync } from "node:fs";
import { normalize } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import {
  ORCA_LIST_LIMIT,
  orcaResult,
  runOrca,
} from "../../../../../plugin/shared/orca.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../../../plugin/shared/process-table.ts";
import type { RunResult } from "../../../../../plugin/shared/proc.ts";
import { onlyUnrelatedMountWarnings } from "../../shared/lsof-mounts.ts";
import type { IdleTerminals } from "./worktree-git.ts";

/** One finished `lsof +D` run, as the holder check reads it. */
type LsofRun = Pick<
  RunResult,
  "code" | "signal" | "timedOut" | "bufferExceeded" | "stdout" | "stderr"
>;

/** The first `lsof` run, how to resolve the worktree, and how to run `lsof` again. */
export interface HolderListing {
  result: LsofRun;
  resolve: () => string | null;
  list: () => Promise<LsofRun>;
}

/** The programs that run a script named among their arguments. */
const ORCA_INTERPRETERS = new Set(["node", "bun", "sh", "bash", "dash", "zsh"]);

/**
 * Whether a command line is one of Orca's terminal hosts: its program, or, for
 * an interpreter, the script it runs (the first argument that is not an
 * option), is a file inside an `orcad-artifacts` directory, or is Orca's
 * `orca-provider-exec`. Later arguments never decide, and a program that is
 * not an interpreter never has a script.
 */
function isOrcaHost(args: string): boolean {
  const [program, ...rest] = args.trim().split(/\s+/);
  const script = ORCA_INTERPRETERS.has(program?.split("/").at(-1) ?? "")
    ? rest.find((word) => !word.startsWith("-"))
    : undefined;
  return [program, script].some(
    (word) =>
      word !== undefined &&
      (word.includes("/orcad-artifacts/") ||
        word.split("/").at(-1) === "orca-provider-exec"),
  );
}

/** The process just below the first Orca host above `start`; undefined when none. */
function orcaPaneRoot(
  byPid: ReadonlyMap<number, ProcessRow>,
  start: ProcessRow | undefined,
  isHost: (row: ProcessRow) => boolean,
): number | undefined {
  const seen = new Set<number>();
  let below: number | undefined;
  let at = start;
  while (at !== undefined && at.pid > 1 && !seen.has(at.pid)) {
    seen.add(at.pid);
    if (isHost(at)) return below ?? at.pid;
    below = at.pid;
    at = byPid.get(at.ppid);
  }
  return undefined;
}

/**
 * The members of `pids` that are an Orca terminal host or descend from one
 * through a shell working in the worktree (`inTree`).
 */
function orcaOwnedPids(
  rows: ProcessRow[],
  pids: readonly number[],
  inTree: ReadonlySet<number>,
): Set<number> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const hosts = new Map<number, boolean>();
  const isHost = (row: ProcessRow): boolean => {
    let host = hosts.get(row.pid);
    if (host === undefined) {
      host = isOrcaHost(row.args);
      hosts.set(row.pid, host);
    }
    return host;
  };
  const owned = new Set<number>();
  for (const pid of pids) {
    const root = orcaPaneRoot(byPid, byPid.get(pid), isHost);
    if (root !== undefined && (root === pid || inTree.has(root)))
      owned.add(pid);
  }
  return owned;
}

const LOGIN_SHELLS = new Set([
  "sh",
  "bash",
  "dash",
  "zsh",
  "fish",
  "ksh",
  "tcsh",
  "csh",
]);

/** The options an Orca terminal host starts its login shell with. */
const LOGIN_SHELL_OPTIONS = new Set(["-l", "--login", "-i", "--interactive"]);

/**
 * Whether `row` is an interactive login shell, as Orca's terminal host starts
 * one: a shell program marked as a login shell, with no other argument, so it
 * runs no command (`-c`) and no script.
 */
function isLoginShell(row: ProcessRow): boolean {
  const words = row.args.trim().split(/\s+/);
  const program = words[0] ?? "";
  const name = program.split("/").at(-1) ?? "";
  const shell = name.startsWith("-") ? name.slice(1) : name;
  if (!LOGIN_SHELLS.has(shell)) return false;
  const options = words.slice(1);
  if (options.some((word) => !LOGIN_SHELL_OPTIONS.has(word))) return false;
  return (
    name.startsWith("-") ||
    program.startsWith("-") ||
    options.some((word) => word === "-l" || word === "--login")
  );
}

/**
 * Whether `row` waits at its prompt: asleep (`S`) and the foreground process
 * group of its terminal (`+`). A shell that runs a builtin loop is running
 * (`R`), and one that started a command has handed the terminal's foreground
 * to it.
 */
function waitsAtPrompt(row: ProcessRow): boolean {
  return row.stat.startsWith("S") && row.stat.includes("+");
}

/** Whether `pid` has a child process that is not a zombie. */
function hasChild(pid: number, rows: readonly ProcessRow[]): boolean {
  return rows.some((row) => row.ppid === pid && !row.stat.startsWith("Z"));
}

/** A path as Orca and the disk spell the worktree. */
function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return normalize(path);
  }
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** A host id Orca named: a non-empty string. */
function isHostId(value: unknown): boolean {
  return typeof value === "string" && value !== "";
}

/** Whether `hostScope` names at least one host, every one well formed, and omits none. */
export function coversEveryHost(result: Record<string, unknown>): boolean {
  const scope = result.hostScope;
  return (
    isMapping(scope) &&
    Array.isArray(scope.hostIds) &&
    scope.hostIds.length > 0 &&
    scope.hostIds.every(isHostId) &&
    Array.isArray(scope.omittedHostIds) &&
    scope.omittedHostIds.length === 0
  );
}

/** The process id an `lsof -F` `p` line names; null when it is malformed. */
function listedPid(line: string): number | null {
  if (!/^p\d+$/.test(line)) return null;
  const pid = Number(line.slice(1));
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * The file descriptors an `lsof -F pfn` listing names for each process; null
 * when a line falls outside a process or a pid is malformed.
 */
function listedFiles(stdout: string): Map<number, string[]> | null {
  const files = new Map<number, string[]>();
  let current: string[] | undefined;
  for (const line of stdout.split("\n").map((each) => each.trim())) {
    if (line === "") continue;
    if (line.startsWith("p")) {
      const pid = listedPid(line);
      if (pid === null) return null;
      current = files.get(pid) ?? [];
      files.set(pid, current);
      continue;
    }
    if (current === undefined) return null;
    if (line.startsWith("f")) current.push(line.slice(1));
  }
  return files.size === 0 ? null : files;
}

/**
 * Whether one `lsof +D` run finished cleanly enough to excuse a process: exit
 * 0 or 1 and no complaint beyond unrelated mounts, since a complaint can hide
 * another holder.
 */
function cleanRun(
  result: Pick<
    RunResult,
    "code" | "signal" | "timedOut" | "bufferExceeded" | "stderr"
  >,
  resolve: () => string | null,
  path: string,
): boolean {
  if (result.timedOut || result.signal !== undefined || result.bufferExceeded)
    return false;
  if (result.code !== 0 && result.code !== 1) return false;
  if (!result.stderr.trim()) return true;
  const resolved = resolve();
  return (
    resolved !== null &&
    onlyUnrelatedMountWarnings(result.stderr, [path, resolved])
  );
}

/** The processes a listing names when each holds only its working directory; null otherwise. */
function cwdOnlyPids(stdout: string): number[] | null {
  const files = listedFiles(stdout);
  if (files === null) return null;
  for (const fds of files.values())
    if (fds.length === 0 || fds.some((fd) => fd !== "cwd")) return null;
  return [...files.keys()];
}

/** Whether `row` is an idle Orca login shell: owned, at its prompt, childless. */
function isIdleShell(
  row: ProcessRow | undefined,
  owned: boolean,
  rows: readonly ProcessRow[],
): boolean {
  return (
    owned &&
    row !== undefined &&
    isLoginShell(row) &&
    waitsAtPrompt(row) &&
    !hasChild(row.pid, rows)
  );
}

/**
 * The processes of one finished `lsof +D` run that are idle Orca login
 * shells, or null when any listed process is not one. The run must be clean
 * (`cleanRun`). Each process must hold only its working directory in the
 * worktree (an open file still holds it), be owned by an Orca terminal host,
 * be an interactive login shell that waits at its prompt, and have no child.
 */
async function idleShells(
  result: LsofRun,
  resolve: () => string | null,
  path: string,
  timeoutSec: number,
): Promise<{ pids: number[]; rows: ProcessRow[] } | null> {
  if (!cleanRun(result, resolve, path)) return null;
  const pids = cwdOnlyPids(result.stdout);
  if (pids === null) return null;
  const rows = await processTable(Math.min(5, timeoutSec));
  if (rows === null) return null;
  const owned = orcaOwnedPids(rows, pids, new Set(pids));
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const idle = pids.every((pid) =>
    isIdleShell(byPid.get(pid), owned.has(pid), rows),
  );
  return idle ? { pids, rows } : null;
}

/**
 * Whether Orca's own worktree report (`orca worktree ps --json`) says the
 * worktree has no terminal beyond the `shells` idle ones: it covers every
 * host, lists the worktree once, every agent in it is done, it counts no
 * unreportable terminal, and it counts no more live terminals than there are
 * idle shells (Orca counts an attached idle terminal as live). An unreadable,
 * incomplete or missing report says it cannot tell, so the caller keeps the
 * process as a holder.
 */
async function orcaWorktreeIdle(
  command: string,
  path: string,
  shells: number,
  timeoutSec: number,
): Promise<boolean> {
  const done = await runOrca(
    command,
    ["worktree", "ps", "--limit", String(ORCA_LIST_LIMIT), "--json"],
    timeoutSec,
  );
  const result = orcaResult(done);
  if (result === null) return false;
  if (result.truncated !== false || !Array.isArray(result.worktrees))
    return false;
  if (!coversEveryHost(result)) return false;
  const own = canonicalPath(path);
  const rows = result.worktrees.filter(
    (entry: unknown) =>
      isMapping(entry) &&
      entry.isArchived !== true &&
      typeof entry.path === "string" &&
      canonicalPath(entry.path) === own,
  );
  if (rows.length !== 1) return false;
  const row = rows[0] as Record<string, unknown>;
  if (!Array.isArray(row.agents)) return false;
  for (const agent of row.agents) {
    if (!isMapping(agent) || typeof agent.state !== "string") return false;
    if (agent.state !== "done") return false;
  }
  const live = row.liveTerminalCount;
  const unreadable = row.unverifiableTerminalCount;
  if (!isCount(live) || !isCount(unreadable)) return false;
  return unreadable === 0 && live <= shells;
}

/** The terminals Orca's list ties to `pids` by process id, and those it ties to `path` alone. */
interface TerminalMatches {
  byProcess: Map<number, string>;
  byPath: string[];
}

/** Sorts one `terminal list` entry into `matches`; skips any other entry. */
function matchTerminal(
  entry: unknown,
  own: string,
  pids: readonly number[],
  matches: TerminalMatches,
): void {
  if (!isMapping(entry) || typeof entry.handle !== "string") return;
  const handle = entry.handle;
  if (handle === "") return;
  if (typeof entry.processId === "number") {
    if (
      pids.includes(entry.processId) &&
      !matches.byProcess.has(entry.processId)
    )
      matches.byProcess.set(entry.processId, handle);
    return;
  }
  if (
    typeof entry.worktreePath === "string" &&
    canonicalPath(entry.worktreePath) === own
  )
    matches.byPath.push(handle);
}

/** The entries of Orca's `terminal list --json`; empty when it cannot be read. */
async function orcaTerminals(
  command: string,
  timeoutSec: number,
): Promise<unknown[]> {
  const done = await runOrca(
    command,
    ["terminal", "list", "--limit", String(ORCA_LIST_LIMIT), "--json"],
    timeoutSec,
  );
  const result = orcaResult(done);
  if (result === null || result.truncated !== false) return [];
  return Array.isArray(result.terminals) ? result.terminals : [];
}

/**
 * How the proof names the idle shells `pids`, best effort: a terminal Orca's
 * list ties to a pid names that pid; when exactly one shell is left and the
 * list names exactly one other terminal for the worktree, that terminal names
 * it; every other shell is named by its pid and command line, and any other
 * terminal the list names for the worktree is named too. An unreadable list
 * names every shell by its pid.
 */
async function orcaTerminalNames(
  command: string,
  path: string,
  pids: readonly number[],
  byPid: ReadonlyMap<number, ProcessRow>,
  timeoutSec: number,
): Promise<string[]> {
  const own = canonicalPath(path);
  const matches: TerminalMatches = { byProcess: new Map(), byPath: [] };
  for (const entry of await orcaTerminals(command, timeoutSec))
    matchTerminal(entry, own, pids, matches);
  const byPath = [...new Set(matches.byPath)].filter(
    (handle) => ![...matches.byProcess.values()].includes(handle),
  );
  const named = [...matches.byProcess].map(
    ([pid, handle]) => `terminal ${handle} (PID ${pid})`,
  );
  const unmatched = pids.filter((pid) => !matches.byProcess.has(pid));
  const [handle] = byPath;
  const [pid] = unmatched;
  if (byPath.length === 1 && unmatched.length === 1)
    return [...named, `terminal ${handle} (PID ${pid})`];
  const processName = (each: number): string => {
    const args = byPid.get(each)?.args.trim();
    return args ? `process ${each} (${args})` : `process ${each}`;
  };
  return [
    ...named,
    ...byPath.map((each) => `terminal ${each}`),
    ...unmatched.map(processName),
  ];
}

/**
 * The idle Orca login shells (`idleShells`) a listing names, with the second
 * `lsof` run that confirms them, or null when any listed process stays a
 * holder: the machine-configured Orca's own worktree report must say the
 * worktree runs nothing else, and a second `lsof` and process table read after
 * that report must still find only the same idle shells. With no configured
 * Orca command, no readable process table or no usable report, null.
 */
export async function excusedShells(
  path: string,
  orca: string | undefined,
  { result, resolve, list }: HolderListing,
  timeoutSec: number,
): Promise<{ again: LsofRun; idle: IdleTerminals } | null> {
  // Only Orca the machine configures for gc may clear a holder: one found on
  // PATH or in the environment is not the authority gc's plan names.
  const command = orca?.trim();
  if (!command) return null;
  const shells = await idleShells(result, resolve, path, timeoutSec);
  if (shells === null) return null;
  const callBudget = Math.min(10, timeoutSec);
  if (!(await orcaWorktreeIdle(command, path, shells.pids.length, callBudget)))
    return null;
  const named = await orcaTerminalNames(
    command,
    path,
    shells.pids,
    new Map(shells.rows.map((row) => [row.pid, row])),
    callBudget,
  );
  // A shell can start a command while Orca answers: read the holders again.
  const again = await list();
  const recheck = await idleShells(again, resolve, path, timeoutSec);
  if (
    recheck === null ||
    recheck.pids.length !== shells.pids.length ||
    recheck.pids.some((pid) => !shells.pids.includes(pid))
  )
    return null;
  return {
    again,
    idle: { pids: new Set(shells.pids), terminals: named },
  };
}
