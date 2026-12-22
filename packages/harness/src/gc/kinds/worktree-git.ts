/** Bounded Git and forge observations; no checkout-provided commands run. */
import {
  constants,
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, normalize } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  ORCA_LIST_LIMIT,
  orcaCommandOrInstalled,
  orcaResult,
  runOrca,
} from "../../../../../plugin/shared/orca.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../../../plugin/shared/process-table.ts";
import {
  readTimeoutEnv,
  run,
  type RunResult,
} from "../../../../../plugin/shared/proc.ts";
import { onlyUnrelatedMountWarnings } from "../../shared/lsof-mounts.ts";
import { gcGit as git, gitEnvironment, refStore } from "../git.ts";
import type { WorktreeRequest } from "./worktree-evidence.ts";
import { unlessVanished } from "../vanished.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export async function ancestry(
  root: string,
  head: string,
  ancestor: string,
): Promise<boolean | null> {
  const result = await run(
    [
      "git",
      "--no-optional-locks",
      // A replacement ref would fabricate ancestry between unrelated commits.
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-C",
      root,
      "merge-base",
      "--is-ancestor",
      head,
      ancestor,
    ],
    { timeoutSec: 30, env: gitEnvironment() },
  );
  if (result.code === 0) return true;
  return result.code === 1 ? false : null;
}
function commitIds(output: string): Outcome<string[], "malformed"> {
  if (!output) return ok([]);
  const ids: string[] = [];
  for (const line of output.split("\n")) {
    const match = /^(\S+)\trefs\/heads\/.+$/.exec(line);
    if (!match || !COMMIT.test(match[1] ?? ""))
      return failed("malformed", "Malformed remote branch inventory");
    ids.push(match[1] as string);
  }
  return ok(ids);
}
/** The commits a remote's branches point at, read through its URL. */
async function remoteHeads(
  root: string,
  name: string,
): Promise<Outcome<string[]>> {
  const url = await git(root, ["remote", "get-url", name]);
  if (!url.ok) return url;
  const listed = await git(root, ["ls-remote", "--heads", "--", url.value]);
  if (!listed.ok) return listed;
  return commitIds(listed.value);
}
/** Whether one of `tips` contains `head`; null when some could not be told and none does. */
async function coveredByTip(
  root: string,
  head: string,
  tips: string[],
): Promise<boolean | null> {
  let unknown = false;
  for (const tip of tips) {
    const covered = await ancestry(root, head, tip);
    if (covered === true) return true;
    if (covered === null) unknown = true;
  }
  return unknown ? null : false;
}
export async function localOnlyCommits(
  root: string,
  head: string,
): Promise<Outcome<boolean | null>> {
  const remotes = await git(root, ["remote"]);
  if (!remotes.ok) return remotes;
  const names = remotes.value.split("\n").filter(Boolean);
  let unknown = false;
  for (const name of names) {
    const heads = await remoteHeads(root, name);
    if (!heads.ok) return heads;
    const covered = await coveredByTip(root, head, heads.value);
    if (covered === true) return ok(false);
    if (covered === null) unknown = true;
  }
  return ok(unknown ? null : true);
}
function forgeRepository(remote: string): Outcome<string, "unknown-forge"> {
  const ssh = /^(?:[^@/]+@)?([^:/]+):([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote);
  if (ssh) return ok(`${ssh[1]}/${ssh[2]}`);
  let url: URL;
  try {
    url = new URL(remote);
  } catch (error) {
    return failed(
      "unknown-forge",
      "Cannot derive a forge repository from the remote URL",
      error,
    );
  }
  const path = url.pathname.replace(/^\//, "").replace(/\.git$/, "");
  if (!/^[^/]+\/[^/]+$/.test(path))
    return failed(
      "unknown-forge",
      "Remote URL does not identify one forge repository",
    );
  return ok(`${url.host}/${path}`);
}
function requestSource(
  value: Record<string, unknown>,
): Outcome<string, "malformed"> {
  if (
    !isMapping(value.headRepository) ||
    !isMapping(value.headRepositoryOwner) ||
    typeof value.headRepository.name !== "string" ||
    !value.headRepository.name ||
    typeof value.headRepositoryOwner.login !== "string" ||
    !value.headRepositoryOwner.login
  )
    return failed(
      "malformed",
      "Pull request source repository could not be verified",
    );
  return ok(`${value.headRepositoryOwner.login}/${value.headRepository.name}`);
}
function request(
  value: unknown,
  source: string,
): Outcome<WorktreeRequest | null, "malformed"> {
  if (!isMapping(value))
    return failed("malformed", "Malformed pull request record");
  const from = requestSource(value);
  if (!from.ok) return from;
  if (from.value.toLowerCase() !== source.toLowerCase()) return ok(null);
  if (typeof value.headRefOid !== "string" || !COMMIT.test(value.headRefOid))
    return failed("malformed", "Malformed pull request head");
  if (!["OPEN", "MERGED", "CLOSED"].includes(String(value.state)))
    return failed("malformed", "Malformed pull request state");
  const number = requestNumber(value.number);
  if (!number.ok) return number;
  return ok({
    state: value.state as WorktreeRequest["state"],
    head: value.headRefOid,
    ...(number.value === null ? {} : { number: number.value }),
  });
}
/** A pull request's number, null when the forge did not answer one. */
function requestNumber(value: unknown): Outcome<number | null, "malformed"> {
  if (value === undefined) return ok(null);
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? ok(value)
    : failed("malformed", "Malformed pull request number");
}
/** The forge repository `remote` names, as `owner/name` under its host. */
async function remoteRepository(
  root: string,
  remote: string,
): Promise<Outcome<string>> {
  const url = await git(root, ["remote", "get-url", remote]);
  return url.ok ? forgeRepository(url.value) : url;
}
/** GH_CALL_TIMEOUT as an outcome: a bad value is a failure, never a throw. */
function lookupDeadline(): Outcome<number> {
  const read = readTimeoutEnv("GH_CALL_TIMEOUT", 30);
  return read.ok
    ? ok(read.seconds)
    : failed(
        "configuration",
        `GH_CALL_TIMEOUT must be a positive whole number of seconds no greater than 2147483 (got '${read.raw}')`,
      );
}

/** The forge repository a lookup asks and its deadline, as one outcome. */
async function lookupTarget(
  root: string,
  remote: string,
): Promise<Outcome<{ repository: string; deadline: number }>> {
  const repository = await remoteRepository(root, remote);
  if (!repository.ok) return repository;
  const deadline = lookupDeadline();
  if (!deadline.ok) return deadline;
  return ok({ repository: repository.value, deadline: deadline.value });
}

/** The deadline remains visible alongside any diagnostic the forge printed. */
function lookupError(result: { timedOut?: boolean; stderr: string }): string {
  const diagnostic = result.stderr.trim();
  const reason = result.timedOut
    ? `pull request lookup exceeded its deadline${diagnostic ? `: ${diagnostic}` : ""}`
    : diagnostic;
  return `Forge inventory unavailable: ${reason}`;
}

export async function requests(
  root: string,
  remote: string,
  branch: string,
): Promise<Outcome<WorktreeRequest[]>> {
  const lookup = await lookupTarget(root, remote);
  if (!lookup.ok) return lookup;
  const { repository, deadline } = lookup.value;
  const result = await run(
    [
      "gh",
      "pr",
      "list",
      "--repo",
      repository,
      "--head",
      branch,
      "--state",
      "all",
      "--limit",
      "200",
      "--json",
      "number,state,headRefOid,headRepository,headRepositoryOwner",
    ],
    { cwd: root, timeoutSec: deadline, env: gitEnvironment() },
  );
  if (result.code !== 0)
    return failed("forge-unavailable", lookupError(result));
  const values: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(values) || values.length >= 200)
    return failed("incomplete", "Pull request inventory is incomplete");
  // --head matches branch names in forks too; only this remote is evidence.
  const source = repository.slice(repository.indexOf("/") + 1);
  const matched: WorktreeRequest[] = [];
  for (const value of values) {
    const one = request(value, source);
    if (!one.ok) return one;
    if (one.value) matched.push(one.value);
  }
  return ok(matched);
}
/**
 * The pull request numbered `pr` on `remote`'s repository, as `requests`
 * reports one: for a detached tree a drive attached, which has no branch to
 * list pull requests by (`shared/driven-tree.ts`).
 */
export async function requestByNumber(
  root: string,
  remote: string,
  pr: number,
): Promise<Outcome<WorktreeRequest[]>> {
  const lookup = await lookupTarget(root, remote);
  if (!lookup.ok) return lookup;
  const { repository, deadline } = lookup.value;
  const result = await run(
    [
      "gh",
      "pr",
      "view",
      String(pr),
      "--repo",
      repository,
      "--json",
      "number,state,headRefOid,headRepository,headRepositoryOwner",
    ],
    { cwd: root, timeoutSec: deadline, env: gitEnvironment() },
  );
  if (result.code !== 0)
    return failed("forge-unavailable", lookupError(result));
  const matched = request(
    JSON.parse(result.stdout),
    repository.slice(repository.indexOf("/") + 1),
  );
  if (!matched.ok) return matched;
  return ok(matched.value ? [matched.value] : []);
}
/** How the forge refuses a commit it does not have (HTTP 422). */
const UNKNOWN_COMMIT = /No commit found for SHA[\s\S]*HTTP 422/;
/** The most pull requests one commit lookup reads; a full page is incomplete. */
const COMMIT_REQUESTS_PAGE = 100;
/** A REST pull request record's state, as `gh pr` names it. */
function commitRequestState(
  value: Record<string, unknown>,
): Outcome<WorktreeRequest["state"], "malformed"> {
  if (value.state !== "open" && value.state !== "closed")
    return failed("malformed", "Malformed pull request state");
  const merged = value.merged_at;
  if (merged !== null && typeof merged !== "string")
    return failed("malformed", "Malformed pull request merge time");
  if (value.state === "open") return ok("OPEN");
  return ok(merged ? "MERGED" : "CLOSED");
}
/**
 * One entry of the forge's pull requests for a commit, as `request` reads a
 * `gh pr` record: the REST form names its state in lower case and a merge by
 * `merged_at`. The endpoint is scoped to this repository, so a record from a
 * fork, or from one the forge no longer has, is still this repository's
 * pull request and counts.
 */
function commitRequest(value: unknown): Outcome<WorktreeRequest, "malformed"> {
  if (!isMapping(value) || !isMapping(value.head))
    return failed("malformed", "Malformed pull request record");
  return commitRequestFields(value, value.head);
}
/** The head, state and number of a REST pull request record. */
function commitRequestFields(
  value: Record<string, unknown>,
  head: Record<string, unknown>,
): Outcome<WorktreeRequest, "malformed"> {
  if (typeof head.sha !== "string" || !COMMIT.test(head.sha))
    return failed("malformed", "Malformed pull request head");
  const state = commitRequestState(value);
  if (!state.ok) return state;
  const number = requestNumber(value.number);
  if (!number.ok) return number;
  return number.value === null
    ? failed("malformed", "Malformed pull request number")
    : ok({ state: state.value, head: head.sha, number: number.value });
}
/**
 * The pull requests of `remote`'s repository whose commits include `commit`,
 * as `requests` reports a branch's: for a detached tree no drive record
 * describes, which has no branch to list pull requests by. The forge answers
 * the pull request that brought a commit into its default branch, else the
 * open and merged ones that carry it; every one it names is evidence.
 */
export async function requestsForCommit(
  root: string,
  remote: string,
  commit: string,
): Promise<Outcome<WorktreeRequest[]>> {
  if (!COMMIT.test(commit))
    return failed("malformed", "Malformed worktree commit");
  const lookup = await lookupTarget(root, remote);
  if (!lookup.ok) return lookup;
  const { repository, deadline } = lookup.value;
  const host = repository.slice(0, repository.indexOf("/"));
  const source = repository.slice(host.length + 1);
  const result = await run(
    [
      "gh",
      "api",
      "--hostname",
      host,
      `repos/${source}/commits/${commit}/pulls?per_page=${COMMIT_REQUESTS_PAGE}`,
    ],
    { cwd: root, timeoutSec: deadline, env: gitEnvironment() },
  );
  // A commit only this machine has is in no pull request.
  if (
    result.code !== 0 &&
    !result.timedOut &&
    UNKNOWN_COMMIT.test(result.stderr)
  )
    return ok([]);
  if (result.code !== 0)
    return failed("forge-unavailable", lookupError(result));
  let values: unknown;
  try {
    values = JSON.parse(result.stdout);
  } catch (error) {
    return failed("malformed", "Malformed pull request inventory", error);
  }
  if (!Array.isArray(values) || values.length >= COMMIT_REQUESTS_PAGE)
    return failed("incomplete", "Pull request inventory is incomplete");
  const matched: WorktreeRequest[] = [];
  for (const value of values) {
    const one = commitRequest(value);
    if (!one.ok) return one;
    matched.push(one.value);
  }
  return ok(matched);
}

/** An idle terminal the holder check excused, as the proof names it. */
export interface IdleTerminals {
  pids: ReadonlySet<number>;
  terminals: string[];
}

/**
 * What the holder check made of one `lsof` run: a finding, or why it cannot say.
 * `idle` names terminals a terminal host reports idle; a listing of only those
 * is not held.
 */
export type HolderReading =
  | { held: boolean; idleTerminals?: string[] }
  | { held: null; unknown: string };

/** The process ids an `lsof -F pfn` listing names; null when it names none. */
function listedPids(stdout: string): number[] | null {
  const pids = new Set<number>();
  for (const line of stdout.split("\n")) {
    const match = /^p(\d+)$/.exec(line.trim());
    if (match === null) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    pids.add(pid);
  }
  return pids.size === 0 ? null : [...pids];
}

/**
 * Reads one `lsof +D` run over the worktree. `lsof` exits 1 whenever it
 * warns about a mount it cannot stat, whether or not it also listed
 * processes, so the exit status says nothing about holders by itself: a
 * listed process is a holder, and an empty listing is "not held" only when
 * every complaint on standard error is about a mount unrelated to the
 * worktree. A listing of only `idle` processes is not held. A run that was
 * killed or cut off, a complaint that could hide a holder, or an exit status
 * that is no listing at all leaves the reading unknown, with what made it so.
 */
export function holderReading(
  result: Pick<
    RunResult,
    "code" | "signal" | "timedOut" | "bufferExceeded" | "stdout" | "stderr"
  >,
  resolve: () => string | null,
  path: string,
  idle?: IdleTerminals,
): HolderReading {
  const unknown = (why: string): HolderReading => ({
    held: null,
    unknown: why,
  });
  // A killed or cut-off run may have stopped before it read any process.
  if (result.timedOut) return unknown("lsof ran past its deadline");
  if (result.signal !== undefined)
    return unknown(`lsof was killed by ${result.signal}`);
  if (result.bufferExceeded) return unknown("lsof's output was cut off");
  // A listing from a run that finished: a process is in the worktree,
  // whatever lsof also complained of or exited with.
  if (result.stdout.trim()) {
    if (idle !== undefined) {
      const pids = listedPids(result.stdout);
      if (pids?.every((pid) => idle.pids.has(pid)) === true)
        return idle.terminals.length === 0
          ? { held: false }
          : { held: false, idleTerminals: idle.terminals };
    }
    return { held: true };
  }
  if (result.stderr.trim()) {
    const resolved = resolve();
    if (resolved === null)
      return unknown("the worktree path could not be resolved");
    if (!onlyUnrelatedMountWarnings(result.stderr, [path, resolved]))
      return unknown(
        "lsof's standard error holds more than warnings about unrelated mounts (an error, or a warning about the worktree's own mount, a mount inside it, or a mount named with escapes)",
      );
  }
  if (result.code === 1) return { held: false };
  return unknown(
    result.code === 0
      ? "lsof exited 0 without listing a process"
      : `lsof exited ${result.code} without a listing`,
  );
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

/** Whether `row` is a login shell, as Orca's terminal host starts one. */
function isLoginShell(row: ProcessRow): boolean {
  const words = row.args.trim().split(/\s+/);
  const program = words[0] ?? "";
  const name = program.split("/").at(-1) ?? "";
  const shell = name.startsWith("-") ? name.slice(1) : name;
  if (!LOGIN_SHELLS.has(shell)) return false;
  return (
    name.startsWith("-") ||
    program.startsWith("-") ||
    words.slice(1).some((word) => word === "-l" || word === "--login")
  );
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

/**
 * Whether Orca's own worktree report (`orca worktree ps --json`) says the
 * worktree has no terminal with a running command: it lists the worktree once,
 * every agent in it is done, and it counts no live or unreportable terminal.
 * An unreadable, incomplete or missing report says it cannot tell, so the
 * caller keeps the process as a holder.
 */
async function orcaWorktreeIdle(
  command: string,
  path: string,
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
  return live === 0 && unreadable === 0;
}

/**
 * The terminals Orca's terminal list names for `path` or `pids`, best effort:
 * empty when the list cannot be read, so the caller still names the process by
 * its pid.
 */
async function orcaTerminalNames(
  command: string,
  path: string,
  pids: readonly number[],
  timeoutSec: number,
): Promise<string[]> {
  const done = await runOrca(
    command,
    ["terminal", "list", "--limit", String(ORCA_LIST_LIMIT), "--json"],
    timeoutSec,
  );
  const result = orcaResult(done);
  if (result === null) return [];
  if (result.truncated !== false || !Array.isArray(result.terminals)) return [];
  const own = canonicalPath(path);
  const named: string[] = [];
  const seen = new Set<string>();
  for (const entry of result.terminals) {
    if (!isMapping(entry) || typeof entry.handle !== "string") continue;
    if (entry.handle === "" || seen.has(entry.handle)) continue;
    const byPid =
      typeof entry.processId === "number"
        ? pids.includes(entry.processId)
        : null;
    const byPath =
      byPid === null &&
      typeof entry.worktreePath === "string" &&
      canonicalPath(entry.worktreePath) === own;
    if (byPid !== true && !byPath) continue;
    seen.add(entry.handle);
    named.push(
      typeof entry.processId === "number"
        ? `terminal ${entry.handle} (PID ${entry.processId})`
        : `terminal ${entry.handle}`,
    );
  }
  return named;
}

/**
 * The processes holding `path`: `lsof +D` lists them, and a process an Orca
 * terminal host accounts for whose terminal has no running command holds
 * nothing for gc once Orca's own worktree report says the worktree is idle.
 * With no Orca, no readable process table or no usable report, every listed
 * process stays a holder.
 */
export async function holderOf(
  path: string,
  timeoutSec = 30,
  orca?: string,
): Promise<HolderReading> {
  const result = await run(["lsof", "-nP", "-F", "pfn", "+D", path], {
    timeoutSec: Math.min(30, timeoutSec),
    env: gitEnvironment(),
  });
  const resolve = () => {
    const resolved = attempt("unreadable", "Cannot resolve the worktree", () =>
      realpathSync.native(path),
    );
    return resolved.ok ? resolved.value : null;
  };
  const reading = holderReading(result, resolve, path);
  if (reading.held !== true) return reading;
  const pids = listedPids(result.stdout);
  if (pids === null) return reading;
  const command = orca?.trim() || orcaCommandOrInstalled(process.env);
  const rows = await processTable(Math.min(5, timeoutSec));
  if (rows === null) return reading;
  const listed = new Set(pids);
  const owned = orcaOwnedPids(rows, pids, listed);
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  for (const pid of pids) {
    const row = byPid.get(pid);
    if (
      !owned.has(pid) ||
      row === undefined ||
      !isLoginShell(row) ||
      hasChild(pid, rows)
    )
      return reading;
  }
  const callBudget = Math.min(10, timeoutSec);
  if (!(await orcaWorktreeIdle(command, path, callBudget))) return reading;
  const names = await orcaTerminalNames(command, path, pids, callBudget);
  const named =
    names.length > 0
      ? names
      : pids.map((pid) => {
          const args = byPid.get(pid)?.args.trim();
          return args ? `process ${pid} (${args})` : `process ${pid}`;
        });
  return holderReading(result, resolve, path, {
    pids: listed,
    terminals: named,
  });
}

/**
 * Read the latest HEAD entry directly. Git's reflog walk can fall back to the
 * branch's log. The reflog's file timestamp is the observed write time: its
 * entry's committer timestamp may be deliberately backdated.
 */
type HeadReflogTime = { mtimeMs: number; empty: boolean } | null;

function headReflogTime(admin: string): Outcome<HeadReflogTime> {
  const reading = attempt("unreadable", "Cannot read the HEAD reflog", () => {
    const path = join(admin, "logs", "HEAD");
    let descriptor: number;
    try {
      descriptor = openSync(
        path,
        constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return ok(null);
      return failed("unreadable", "Cannot open the HEAD reflog", error);
    }
    try {
      const reflog = readReflogTail(descriptor, path);
      if (!reflog.ok) return reflog;
      if (reflog.value.entry === null)
        return ok({ mtimeMs: reflog.value.mtimeMs, empty: true });
      const parsed = parseReflogTimestamp(reflog.value.entry);
      if (!parsed.ok) return parsed;
      return ok({ mtimeMs: reflog.value.mtimeMs, empty: false });
    } finally {
      closeSync(descriptor);
    }
  });
  return reading.ok ? reading.value : reading;
}

function readReflogTail(
  descriptor: number,
  path: string,
): Outcome<{ entry: string | null; mtimeMs: number }> {
  const file = fstatSync(descriptor);
  if (!file.isFile())
    return failed("unreadable", "HEAD reflog is not a regular file");
  // Bound the read and fail closed if the final entry does not fit.
  const tail = Buffer.alloc(Math.min(file.size, 64 * 1024));
  const start = file.size - tail.length;
  if (
    tail.length > 0 &&
    (readSync(descriptor, tail, 0, tail.length, start) !== tail.length ||
      tail.at(-1) !== 10)
  )
    return failed(
      "unreadable",
      "HEAD reflog changed or has an incomplete entry",
    );
  const opened = fstatSync(descriptor);
  const named = statSync(path);
  if (
    opened.size !== file.size ||
    named.size !== opened.size ||
    opened.mtimeMs !== file.mtimeMs ||
    named.mtimeMs !== opened.mtimeMs
  )
    return failed("unreadable", "HEAD reflog changed while it was read");
  if (opened.dev !== named.dev || opened.ino !== named.ino)
    return failed("unreadable", "HEAD reflog was replaced while it was read");
  if (file.size === 0) return ok({ entry: null, mtimeMs: opened.mtimeMs });
  const previous = tail.subarray(0, -1).lastIndexOf(10);
  if (previous < 0 && start !== 0)
    return failed(
      "unreadable",
      "Latest HEAD reflog entry exceeds the read limit",
    );
  return ok({
    entry: tail.toString("utf8", previous + 1, tail.length - 1),
    mtimeMs: opened.mtimeMs,
  });
}

function parseReflogTimestamp(entry: string): Outcome<number> {
  const malformed = () =>
    failed("malformed", "Cannot read the latest HEAD reflog entry");
  const tab = entry.indexOf("\t");
  const firstSpace = entry.indexOf(" ");
  const secondSpace = firstSpace < 0 ? -1 : entry.indexOf(" ", firstSpace + 1);
  if (tab < 0 || secondSpace < 0 || secondSpace > tab) return malformed();
  const oldId = entry.slice(0, firstSpace);
  const newId = entry.slice(firstSpace + 1, secondSpace);
  if (
    !COMMIT.test(oldId) ||
    !COMMIT.test(newId) ||
    oldId.length !== newId.length
  )
    return malformed();

  const identityAndTime = entry.slice(secondSpace + 1, tab);
  const zoneSpace = identityAndTime.lastIndexOf(" ");
  const timeSpace =
    zoneSpace < 0 ? -1 : identityAndTime.lastIndexOf(" ", zoneSpace - 1);
  if (timeSpace < 0) return malformed();
  const identity = identityAndTime.slice(0, timeSpace);
  const seconds = identityAndTime.slice(timeSpace + 1, zoneSpace);
  const zone = identityAndTime.slice(zoneSpace + 1);
  const emailStart = identity.lastIndexOf("<");
  if (
    emailStart < 1 ||
    identity.at(emailStart - 1) !== " " ||
    !identity.endsWith(">") ||
    identity.slice(0, emailStart - 1).match(/[<>]/) !== null ||
    identity.slice(emailStart + 1, -1).match(/[<>]/) !== null ||
    !/^[0-9]+$/.test(seconds) ||
    !/^[+-][0-9]{4}$/.test(zone)
  )
    return malformed();
  const milliseconds = Number(seconds) * 1000;
  return Number.isSafeInteger(milliseconds) ? ok(milliseconds) : malformed();
}

/**
 * How long ago anything in the worktree, or HEAD itself, last changed.
 * The walk is bounded by `deadline`, checked per entry, and fails
 * `timed-out` once it passes.
 */
type WorktreeActivity = { idleMs: number; emptyHeadReflog: boolean };

export function worktreeActivity(
  path: string,
  admin: string,
  deadline = currentMs() + 30_000,
): Outcome<WorktreeActivity> {
  let newest = 0;
  const late = () =>
    failed("timed-out", "Worktree activity scan exceeded its deadline");
  // Checked per entry: one flat directory can hold enough files to overrun.
  const walk = (dir: string): boolean => {
    if (currentMs() > deadline) return false;
    const opened = unlessVanished(() => ({
      changed: lstatSync(dir).mtimeMs,
      entries: readdirSync(dir, { withFileTypes: true }),
    }));
    // An entry deleted during the walk is skipped, and is activity now.
    newest = Math.max(newest, opened?.changed ?? currentMs());
    for (const entry of opened?.entries ?? []) {
      if (currentMs() > deadline) return false;
      const child = join(dir, entry.name);
      const changed = unlessVanished(() => lstatSync(child).mtimeMs);
      newest = Math.max(newest, changed ?? currentMs());
      if (changed === null) continue;
      if (entry.isDirectory() && !walk(child)) return false;
    }
    return true;
  };
  if (!walk(path)) return late();
  // Sample HEAD after walking so moves during the walk are reflected in the age.
  const headTime = headReflogTime(admin);
  if (!headTime.ok) return headTime;
  return ok({
    idleMs: currentMs() - Math.max(newest, headTime.value?.mtimeMs ?? 0),
    emptyHeadReflog: headTime.value?.empty ?? true,
  });
}
/** Confirm an empty loose log represents the actual ref store before using tree-only times. */
export async function verifiedWorktreeActivity(
  path: string,
  admin: string,
): Promise<Outcome<WorktreeActivity>> {
  const idle = worktreeActivity(path, admin);
  if (!idle.ok || !idle.value.emptyHeadReflog) return idle;
  const store = await refStore(path);
  if (!store.ok) return store;
  if (store.value !== "files")
    return failed(
      "unreadable",
      `Cannot read the worktree HEAD reflog from git's ${store.value} ref store`,
    );
  // The ref-store query ran Git. Read HEAD again in case a log appeared.
  const headTime = headReflogTime(admin);
  if (!headTime.ok) return headTime;
  if (headTime.value === null) return idle;
  return ok({
    idleMs: Math.min(idle.value.idleMs, currentMs() - headTime.value.mtimeMs),
    emptyHeadReflog: headTime.value.empty,
  });
}
export async function aheadOfBase(
  root: string,
  remote: string,
  base: string,
): Promise<Outcome<number>> {
  const format = await git(root, ["check-ref-format", `refs/heads/${base}`]);
  if (!format.ok) return format;
  const url = await git(root, ["remote", "get-url", remote]);
  if (!url.ok) return url;
  const listed = await git(root, [
    "ls-remote",
    "--heads",
    "--",
    url.value,
    `refs/heads/${base}`,
  ]);
  if (!listed.ok) return listed;
  const tips = commitIds(listed.value);
  if (!tips.ok) return tips;
  if (tips.value.length !== 1)
    return failed(
      "no-base-tip",
      "The configured base has no unique remote tip",
    );
  const counted = await git(root, [
    "rev-list",
    "--count",
    `${tips.value[0]}..HEAD`,
  ]);
  if (!counted.ok) return counted;
  const count = Number(counted.value);
  if (!Number.isSafeInteger(count) || count < 0)
    return failed("malformed", "Cannot determine commits ahead of the base");
  return ok(count);
}
