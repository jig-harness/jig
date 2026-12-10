/**
 * What Orca says of the processes it hosts, for the process runtime. Orca's
 * terminal host, its server and its chat-session provider run from its
 * install directory, and the shells and agents they start descend from them.
 * The process scan cannot tell whether such a process is idle or working;
 * Orca can, so for a workspace that Orca lists, its row judges them: its
 * `unverifiableTerminalCount` replaces the count of the processes Orca owns,
 * and its agents are the workspace's. A process no Orca host accounts for is
 * never judged here. Without Orca-owned processes, or without a whole
 * listing and a row for the workspace, nothing changes.
 */
import {
  orcaCommandOrInstalled,
  orcaFailure,
  orcaResult,
} from "../../../shared/orca.ts";
import { isRecord } from "../../../shared/guards.ts";
import { run } from "../../../shared/proc.ts";
import type { ProcessRow } from "../../../shared/process-table.ts";
import { realPath } from "../../../shared/worktree-hooks.ts";
import { agents, partial, ROW_LIMIT, terminalCount } from "./orca.ts";
import type { AgentSession } from "./port.ts";

/** Orca's host-wide workspace listing, or why it cannot be read. */
export type OrcaListing = (
  timeoutSec: number,
  signal?: AbortSignal,
) => Promise<Record<string, unknown> | string>;

/** The listing from Orca's own command (`orca worktree ps --json`). */
export const orcaWorktreeListing: OrcaListing = async (timeoutSec, signal) => {
  const done = await run(
    [
      orcaCommandOrInstalled(process.env),
      "worktree",
      "ps",
      "--limit",
      String(ROW_LIMIT),
      "--json",
    ],
    { timeoutSec, stderr: "pipe", ...(signal === undefined ? {} : { signal }) },
  );
  return orcaResult(done) ?? `orca worktree ps failed ${orcaFailure(done)}`;
};

/** The programs that run a script named among their arguments. */
const INTERPRETERS = new Set(["node", "bun", "sh", "bash", "dash", "zsh"]);

/**
 * Whether a command line is one of Orca's hosts: its program, or, for an
 * interpreter, the script it runs (the first argument that is not an option),
 * is a file inside an `orcad-artifacts` directory, or is Orca's
 * `orca-provider-exec`. Later arguments never decide, and a program that is
 * not an interpreter never has a script: its arguments may be an option's
 * value (`git -C <path>`), which names a path without running it.
 */
export function isOrcaHost(args: string): boolean {
  const [program, ...rest] = args.trim().split(/\s+/);
  const script = INTERPRETERS.has(program?.split("/").at(-1) ?? "")
    ? rest.find((word) => !word.startsWith("-"))
    : undefined;
  return [program, script].some(
    (word) =>
      word !== undefined &&
      (word.includes("/orcad-artifacts/") ||
        word.split("/").at(-1) === "orca-provider-exec"),
  );
}

/**
 * The members of `pids` that are an Orca host or descend from one in `rows`,
 * through a terminal or session of this tree: the process just below the
 * host (the terminal's shell, the session's provider) must be one of
 * `inTree`, the processes working in the tree. A process an Orca session of
 * another workspace started here is that workspace's, which this tree's row
 * does not report, so it counts as any other process does.
 */
export function orcaOwned(
  rows: ProcessRow[],
  pids: number[],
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
    const root = paneRoot(byPid, byPid.get(pid), isHost);
    if (root !== undefined && (root === pid || inTree.has(root)))
      owned.add(pid);
  }
  return owned;
}

/** The process just below the first Orca host above `start` (the host itself when `start` is one); `undefined` when no host is above it. */
function paneRoot(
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

/** What Orca's row for a workspace says: its terminal count and agents, or why it says nothing usable. */
export type OrcaVerdict =
  | { ok: true; unverifiable: number; agents: AgentSession[] }
  | { ok: false; reason: string };

export function orcaVerdict(
  listing: Record<string, unknown> | string,
  tree: string,
): OrcaVerdict {
  if (typeof listing === "string") return { ok: false, reason: listing };
  const cut = partial(listing);
  if (cut !== null) return { ok: false, reason: cut };
  const path = realPath(tree);
  const matched = (listing.worktrees as unknown[])
    .filter(isRecord)
    .filter(
      (w) =>
        w.isArchived !== true &&
        typeof w.path === "string" &&
        realPath(w.path) === path,
    );
  const [row] = matched;
  if (row === undefined)
    return {
      ok: false,
      reason: "orca worktree ps has no row for the workspace",
    };
  if (matched.length > 1)
    return {
      ok: false,
      reason: `orca worktree ps has ${matched.length} rows for the workspace`,
    };
  const listed = agents(row);
  const count = terminalCount(row);
  if (listed === null || count === null)
    return {
      ok: false,
      reason:
        "orca worktree ps reports the workspace's row in an unreadable shape",
    };
  return { ok: true, unverifiable: count, agents: listed };
}

/** One listing per `sessions` call, read the first time a workspace needs it. */
export function listingOnce(
  read: OrcaListing,
  timeoutSec: number,
  signal?: AbortSignal,
): () => Promise<Record<string, unknown> | string> {
  let once: Promise<Record<string, unknown> | string> | null = null;
  return () => {
    once ??= read(timeoutSec, signal).catch(
      (error: unknown) =>
        `orca worktree ps could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
    return once;
  };
}
