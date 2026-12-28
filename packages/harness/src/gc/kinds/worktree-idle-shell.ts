/**
 * Names the Orca login shells that hold a worktree, so a person can close an
 * idle one. It never releases the worktree: a shell at its prompt and a shell
 * whose builtin waits for input (`read`) show the same process state, and
 * Orca's reports do not say which of the two a terminal is in.
 */
import {
  processTable,
  type ProcessRow,
} from "../../../../../plugin/shared/process-table.ts";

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
 * was given no command (`-c`) and no script.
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
 * The processes an `lsof -F pfn` listing names; null when one holds more than
 * its working directory, or a line does not read.
 */
function cwdOnlyPids(stdout: string): number[] | null {
  const pids = new Set<number>();
  for (const line of stdout.split("\n").map((each) => each.trim())) {
    if (/^p[1-9]\d*$/.test(line)) pids.add(Number(line.slice(1)));
    else if (line !== "" && line !== "fcwd" && !line.startsWith("n"))
      return null;
  }
  return pids.size === 0 ? null : [...pids];
}

/**
 * Whether `row` may be waiting at its prompt: a login shell directly under an
 * Orca terminal host, asleep in the foreground of its terminal, with no child
 * that is not a zombie. A builtin waiting for input looks the same.
 */
function mayBeIdle(row: ProcessRow, rows: readonly ProcessRow[]): boolean {
  return (
    isLoginShell(row) &&
    row.stat.startsWith("S") &&
    row.stat.includes("+") &&
    rows.some((each) => each.pid === row.ppid && isOrcaHost(each.args)) &&
    !rows.some((each) => each.ppid === row.pid && !each.stat.startsWith("Z"))
  );
}

/**
 * The shells holding a worktree, by process id and command line, when every
 * process the `lsof -F pfn` listing names is an Orca login shell that may be
 * idle (`mayBeIdle`) and holds only its working directory; empty otherwise.
 */
export async function possiblyIdleShells(
  listing: string,
  timeoutSec: number,
): Promise<string[]> {
  const pids = cwdOnlyPids(listing);
  if (pids === null) return [];
  const rows = await processTable(Math.min(5, timeoutSec));
  if (rows === null) return [];
  const shells: string[] = [];
  for (const pid of pids) {
    const row = rows.find((each) => each.pid === pid);
    if (row === undefined || !mayBeIdle(row, rows)) return [];
    shells.push(`PID ${pid} (${row.args.trim()})`);
  }
  return shells;
}
