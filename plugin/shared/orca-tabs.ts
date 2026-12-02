/**
 * Run tabs: the Orca terminal tabs Jig opens for a run (a drive armed in a
 * tab, a stage the dispatcher launches), closed again once the run ends: a
 * stage the dispatcher launched on every exit its wrapper records, a drive
 * armed in a tab when it ends with nothing left for a person to look at.
 *
 * The opener records each tab it opens: its handle, the PID and start time
 * of the login shell Orca started in it, the worktree, what the run is for
 * (a pull request, an item) and, for a launch, the launch record it runs, so
 * the dispatcher's tick closes the tab of a run whose wrapper died before it
 * could (`closeLaunchTabs`). When a new run opens for the same subject
 * in the same worktree, the opener closes that subject's earlier run tabs.
 * When the tab's own command (the process whose parent is the recorded
 * shell) ends, it calls `endOwnTab`, which starts a detached closer: the
 * closer waits for the command to exit, then closes the tab through Orca
 * while its shell is still alive, since a tab whose shell exited stays as a
 * pane Orca no longer closes by its handle.
 *
 * Only the recorded terminal is closed, never its whole tab, so a pane a
 * person added beside it stays. It is closed only while it is idle: its shell
 * is still the one recorded and has no child process, so a terminal someone
 * typed a command into stays, and the closer gives up as soon as it sees a
 * process that was not there when the run was ending: the ending process
 * lists the shell's children as it ends, and hands that list to the closer. A
 * process table that cannot be read counts as busy. A tab Jig did not record
 * is never touched, and nothing here fails a run: every step reports what it
 * did and the run goes on.
 *
 *   bun orca-tabs.ts close <handle> <pid> [<known pid>,...]
 *
 * is the detached closer: it waits until `<pid>` has exited, then closes the
 * recorded tab `<handle>` if it is idle and no child of its shell is outside
 * the known list.
 */
import { spawn } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runMain } from "./cli.ts";
import { errnoCode, swallow } from "./errors.ts";
import { isRecord } from "./guards.ts";
import { orcaEnvelope, type OrcaRunner, runOrca } from "./orca.ts";
import { type ProcessRow, processTable } from "./process-table.ts";
import { currentIso, currentMs, isoFromMs } from "./time.ts";

type Env = Record<string, string | undefined>;

/** One run tab, as its opener recorded it. */
export interface RunTab {
  version: 1;
  handle: string;
  tabId: string | null;
  /** The login shell Orca started in the tab, by PID and start time. */
  shellPid: number;
  shellStart: string;
  worktree: string;
  /** What the run is for: `pr:<number>` or `item:<key>`. */
  subject: string;
  /** The dispatcher's launch record the tab runs, when a launch opened it; absent for a drive armed in a tab, and on a record an earlier release wrote. */
  launch?: string;
  title: string;
  /** The Orca command the tab was opened with, which closes it too. */
  orca: string;
  openedAt: string;
}

/** What the steps here read and call; tests replace each. */
export interface RunTabDeps {
  root: string;
  orca: OrcaRunner;
  /** The process table, within `timeoutSec` seconds when given. */
  table: (timeoutSec?: number) => Promise<ProcessRow[] | null>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Where run tabs are recorded: `JIG_ORCA_TABS_DIR`, else under the machine's Jig state. */
function tabsRoot(env: Env = process.env): string {
  const dir = env.JIG_ORCA_TABS_DIR?.trim();
  return dir || join(homedir(), ".local", "state", "jig", "orca-tabs");
}

export function defaultRunTabDeps(env: Env = process.env): RunTabDeps {
  return {
    root: tabsRoot(env),
    orca: runOrca,
    table: (timeoutSec) => processTable(timeoutSec),
    now: currentMs,
    sleep: (ms) => new Promise((settle) => setTimeout(settle, ms)),
  };
}

/**
 * The variables a run tab's command carries: the store the opener records
 * into (the tab's shell does not inherit the opener's environment), and the
 * moment (epoch milliseconds) by which the opener will have recorded the tab
 * or given up, so the run's end waits for the record exactly that long
 * instead of finding none. `until` is the opener's own deadline; without
 * one, the opener is bounded by `REGISTRATION_WAIT_MS` from now.
 */
export function runTabEnv(
  env: Env = process.env,
  until: number = currentMs() + REGISTRATION_WAIT_MS,
): string[] {
  const dir = env.JIG_ORCA_TABS_DIR?.trim();
  return [
    `${PENDING_VAR}=${Math.ceil(until) + REGISTRATION_SLACK_MS}`,
    ...(dir ? [`JIG_ORCA_TABS_DIR=${resolve(dir)}`] : []),
  ];
}

const PENDING_VAR = "JIG_ORCA_TAB_PENDING";

/** The wait for a record when the opener names no deadline of its own. */
const REGISTRATION_WAIT_MS = 90_000;

/** Added to the opener's deadline for the clock between the two processes. */
const REGISTRATION_SLACK_MS = 5_000;

/**
 * The moment the opener's record is due by, from the run's environment;
 * null when no record is expected (the variable is unset or not a time).
 */
function pendingUntil(env: Env = process.env): number | null {
  const value = Number(env[PENDING_VAR]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The seconds a call may take when it must end by `until` (epoch ms) and is
 * otherwise bounded by `cap`; null when `until` has passed.
 */
function within(until: number, cap: number): number | null {
  const left = (until - currentMs()) / 1000;
  return left <= 0 ? null : Math.min(cap, left);
}

/** The environment for a command that runs inside a run tab, without the tab's own marker. */
export function withoutRunTabMarker<T extends Env>(env: T): T {
  const rest = { ...env };
  delete rest[PENDING_VAR];
  return rest;
}

/** The subject of a run on a pull request. */
export function prSubject(pr: number | string): string {
  return `pr:${pr}`;
}

/** The handle, tab and shell PID in `orca terminal create`'s result; null when it names no handle or PID. */
export function openedTab(
  result: Record<string, unknown>,
): { handle: string; tabId: string | null; shellPid: number } | null {
  const terminal = isRecord(result.terminal) ? result.terminal : result;
  const { handle, tabId, processId } = terminal;
  if (typeof handle !== "string" || handle === "") return null;
  if (typeof processId !== "number" || !Number.isSafeInteger(processId))
    return null;
  return {
    handle,
    tabId: typeof tabId === "string" ? tabId : null,
    shellPid: processId,
  };
}

/** A worktree path as both openers compare it: resolved, through its links where it exists. */
function treePath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    swallow(error, `${path} does not resolve; compared as written`);
    return resolve(path);
  }
}

function tabFile(root: string, handle: string): string {
  return join(root, `${handle.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
}

function isRunTab(value: unknown): value is RunTab {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.handle === "string" &&
    typeof value.shellPid === "number" &&
    typeof value.shellStart === "string" &&
    typeof value.worktree === "string" &&
    typeof value.subject === "string" &&
    (value.launch === undefined || typeof value.launch === "string") &&
    typeof value.orca === "string"
  );
}

function readTab(path: string): RunTab | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRunTab(parsed) ? parsed : null;
  } catch (error) {
    swallow(error, `run tab record ${path} does not read`);
    return null;
  }
}

/** Every run tab recorded under `root`; a record that does not read is left out. */
export function readRunTabs(root: string): RunTab[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => readTab(join(root, name)))
    .filter((tab): tab is RunTab => tab !== null);
}

/** Delete the record of the tab `handle`; a missing record is already gone. */
export function forgetRunTab(root: string, handle: string): void {
  rmSync(tabFile(root, handle), { force: true });
}

/**
 * Record the tab `orca terminal create` answered `result` for. Returns the
 * record, or why the tab is not recorded (it then stays open after its run).
 */
export async function recordRunTab(
  opened: {
    orca: string;
    result: Record<string, unknown>;
    worktree: string;
    subject: string;
    title: string;
    launch?: string;
  },
  deps: Pick<RunTabDeps, "root" | "table" | "now">,
  until: number = Number.POSITIVE_INFINITY,
): Promise<{ tab: RunTab } | { unrecorded: string }> {
  const tab = openedTab(opened.result);
  if (tab === null)
    return {
      unrecorded: "Orca's answer names no terminal handle and shell PID",
    };
  const budget = within(until, TABLE_CALL_SEC);
  if (budget === null) return { unrecorded: "the launch's time was spent" };
  const rows = await deps.table(budget);
  const shell = rows?.find((row) => row.pid === tab.shellPid);
  if (shell === undefined || shell.start === "")
    return {
      unrecorded: `the tab's shell (PID ${tab.shellPid}) is not in the process table`,
    };
  const record: RunTab = {
    version: 1,
    ...tab,
    shellStart: shell.start,
    worktree: treePath(opened.worktree),
    subject: opened.subject,
    ...(opened.launch === undefined ? {} : { launch: opened.launch }),
    title: opened.title,
    orca: opened.orca,
    openedAt: isoFromMs(deps.now()),
  };
  try {
    mkdirSync(deps.root, { recursive: true });
    const path = tabFile(deps.root, tab.handle);
    writeFileSync(`${path}.tmp`, `${JSON.stringify(record, null, 2)}\n`);
    renameSync(`${path}.tmp`, path);
  } catch (error) {
    return {
      unrecorded: `the record could not be written (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  return { tab: record };
}

/** How long one process-table read may take. */
const TABLE_CALL_SEC = 5;

/** Whether the tab's shell is still the recorded one and has no child process. */
export function tabState(
  tab: RunTab,
  rows: ProcessRow[],
): "idle" | "busy" | "gone" {
  const shell = rows.find((row) => row.pid === tab.shellPid);
  if (shell === undefined || shell.start !== tab.shellStart) return "gone";
  const child = rows.some(
    (row) => row.ppid === tab.shellPid && !row.stat.startsWith("Z"),
  );
  return child ? "busy" : "idle";
}

/** How closing one tab ended. */
export type CloseOutcome =
  | "closed"
  | "busy"
  | "reused"
  | "gone"
  | "shell gone"
  | "out of time"
  | { failed: string };

/** A busy tab is "reused" when a child lies outside the ending run's `known` set. */
function busyOutcome(
  tab: RunTab,
  rows: ProcessRow[],
  known: ReadonlySet<number> | undefined,
): CloseOutcome {
  if (known === undefined) return "busy";
  return childPids(tab, rows).some((p) => !known.has(p)) ? "reused" : "busy";
}

/** Read Orca's answer to a close: drop the record when the tab is closed or stale. */
function closeResult(
  tab: RunTab,
  root: string,
  done: { code: number | null; stdout: string; stderr: string },
): CloseOutcome {
  const envelope = orcaEnvelope(done.stdout);
  const stale =
    envelope?.ok === false && envelope.code === "terminal_handle_stale";
  if (done.code === 0 && envelope?.ok === true) {
    forgetRunTab(root, tab.handle);
    return "closed";
  }
  if (stale) {
    forgetRunTab(root, tab.handle);
    return "gone";
  }
  return {
    failed: `orca terminal close (exit ${done.code}): ${(done.stdout || done.stderr).trim().slice(0, 200)}`,
  };
}

/**
 * Close `tab` through Orca if it is idle. A tab whose shell is gone, or that
 * Orca no longer knows, has its record dropped: Orca cannot close it by its
 * handle any more. Neither call outlasts `until` (epoch ms).
 *
 * With `known` (the shell's children when the run was ending), the one
 * process-table read that decides idleness also decides reuse: a child
 * outside `known` is a person's new work and ends as "reused", which a
 * caller does not retry; a child inside it is the ending run, "busy", which
 * it may.
 */
export async function closeRunTab(
  tab: RunTab,
  deps: Pick<RunTabDeps, "root" | "orca" | "table">,
  until: number = Number.POSITIVE_INFINITY,
  known?: ReadonlySet<number>,
  keepWhenShellGone = false,
  signal?: AbortSignal,
): Promise<CloseOutcome> {
  const tableBudget = within(until, TABLE_CALL_SEC);
  if (tableBudget === null) return "out of time";
  const rows = await deps.table(tableBudget);
  if (rows === null) return "busy";
  const state = tabState(tab, rows);
  if (state === "gone") {
    // The terminal can outlive its shell: only Orca's own answer drops it.
    if (keepWhenShellGone) return "shell gone";
    forgetRunTab(deps.root, tab.handle);
    return "gone";
  }
  if (state === "busy") return busyOutcome(tab, rows, known);
  const closeBudget = within(until, Number.POSITIVE_INFINITY);
  if (closeBudget === null || signal?.aborted === true) return "out of time";
  const done = await deps.orca(
    tab.orca,
    ["terminal", "close", "--terminal", tab.handle, "--json"],
    closeBudget,
  );
  return closeResult(tab, deps.root, done);
}

/** How closing one tab ended, in words. */
export function outcomeText(outcome: CloseOutcome): string {
  return typeof outcome === "string" ? outcome : outcome.failed;
}

/**
 * Close the earlier run tabs for `subject` in `worktree`, keeping `except`
 * (the tab just opened). Returns one line per tab it looked at.
 */
export async function closePreviousTabs(
  run: { worktree: string; subject: string; except: string },
  deps: Pick<RunTabDeps, "root" | "orca" | "table">,
  until: number = Number.POSITIVE_INFINITY,
): Promise<string[]> {
  const worktree = treePath(run.worktree);
  const earlier = readRunTabs(deps.root).filter(
    (tab) =>
      tab.worktree === worktree &&
      tab.subject === run.subject &&
      tab.handle !== run.except,
  );
  const lines: string[] = [];
  for (const tab of earlier) {
    if (currentMs() >= until) {
      lines.push(
        `earlier run tab ${tab.handle} (${tab.title}): left, out of time`,
      );
      continue;
    }
    lines.push(
      `earlier run tab ${tab.handle} (${tab.title}): ${outcomeText(await closeRunTab(tab, deps, until))}`,
    );
  }
  return lines;
}

/**
 * Close the run tabs a launch record's run left, once the run ended without
 * its wrapper closing them: each tab recorded for `launch`, by the idle
 * checks `closeRunTab` makes, through `orca` (the caller's own command,
 * never the one the record carries); a tab whose shell is gone keeps its
 * record, as the terminal may still show. None starts once `signal` aborts. Returns one line per tab it looked at;
 * none when no tab is recorded for the launch.
 */
export async function closeLaunchTabs(
  launch: string,
  orca: string,
  deps: Pick<RunTabDeps, "root" | "orca" | "table">,
  until: number = Number.POSITIVE_INFINITY,
  signal?: AbortSignal,
): Promise<{ tab: RunTab; outcome: CloseOutcome }[]> {
  const ended: { tab: RunTab; outcome: CloseOutcome }[] = [];
  for (const tab of readRunTabs(deps.root).filter((t) => t.launch === launch))
    ended.push({
      tab,
      outcome:
        currentMs() >= until || signal?.aborted === true
          ? "out of time"
          : await closeRunTab(
              { ...tab, orca },
              deps,
              until,
              undefined,
              true,
              signal,
            ),
    });
  return ended;
}

/**
 * Close the run tabs recorded for any of `subjects` in `worktree`, whatever
 * run opened them, by the idle checks `closeRunTab` makes, through `orca`
 * (the caller's own command, never the one the record carries); a tab whose
 * shell is gone keeps its record, as the terminal may still show. For
 * subjects whose runs are over: a merged pull request's earlier drive
 * (`pr:<n>`) or pickup (`item:<key>`), which holds its follow-up back while
 * its tab stays. A process table that does not read closes nothing, and
 * says so; a tab whose close throws is reported as failed and the others
 * are still tried. Returns one entry per tab it looked at; none when no tab
 * is recorded there.
 */
export async function closeSubjectTabs(
  run: { worktree: string; subjects: readonly string[] },
  orca: string,
  deps: Pick<RunTabDeps, "root" | "orca" | "table">,
  until: number = Number.POSITIVE_INFINITY,
): Promise<{ tab: RunTab; outcome: CloseOutcome }[]> {
  const worktree = treePath(run.worktree);
  const tabs = readRunTabs(deps.root).filter(
    (t) => t.worktree === worktree && run.subjects.includes(t.subject),
  );
  if (tabs.length === 0) return [];
  const budget = within(until, TABLE_CALL_SEC);
  if (budget !== null && (await deps.table(budget)) === null)
    return tabs.map((tab) => ({
      tab,
      outcome: {
        failed: "the process table did not read, so it counts as busy",
      },
    }));
  const ended: { tab: RunTab; outcome: CloseOutcome }[] = [];
  for (const tab of tabs)
    ended.push({
      tab,
      outcome: await closeIdle({ ...tab, orca }, deps, until),
    });
  return ended;
}

/** `closeRunTab` for a tab whose shell may be gone, with a throw as its failure. */
async function closeIdle(
  tab: RunTab,
  deps: Pick<RunTabDeps, "root" | "orca" | "table">,
  until: number,
): Promise<CloseOutcome> {
  if (currentMs() >= until) return "out of time";
  try {
    return await closeRunTab(tab, deps, until, undefined, true);
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}

const POLL_MS = 250;

const SELF = import.meta.path;

/**
 * Start the detached closer for `tab`, which waits for `pid` to exit first.
 * It writes what it did, and any failure, to `closer.log` beside the records.
 */
function startCloser(
  tab: RunTab,
  pid: number,
  root: string,
  known: number[],
): void {
  mkdirSync(root, { recursive: true });
  const log = openSync(join(root, "closer.log"), "a");
  try {
    const child = spawn(
      process.execPath,
      [
        "--no-env-file",
        SELF,
        "close",
        tab.handle,
        String(pid),
        known.join(","),
      ],
      // Its own session, so closing the tab does not end the closer, and a
      // directory with no bunfig.toml of a consumer's in it.
      {
        cwd: import.meta.dir,
        detached: true,
        env: { ...process.env, JIG_ORCA_TABS_DIR: root },
        stdio: ["ignore", log, log],
      },
    );
    // A spawn that fails later reports itself here, never as a crash of the run.
    child.on("error", (error) => {
      console.error(
        `run tab ${tab.handle}: its closer failed (${error.message})`,
      );
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}

/**
 * Called by a run tab's own command as it ends: when `closes`, as the
 * caller judges it (the dispatcher's wrapper on every exit it recorded; a
 * drive armed in a tab through drive-pr's `driveExitClosesTab`), closes the
 * tab once this process has exited, else leaves it open. Returns a line for the run's log; null when this process
 * is not a recorded tab's own command (a person's tab, a run under another
 * wrapper, a test).
 *
 * The tab is the record whose shell is this process's parent by PID and
 * start time, so a record kept from a killed run whose shell PID was reused
 * is not taken for it. The children the shell has now are read here, while
 * the run is still its foreground command, and handed to the closer as the
 * work that is not new.
 */
export async function endOwnTab(
  closes: boolean,
  root: string = tabsRoot(),
  self: { pid: number; ppid: number } = process,
  start: (
    tab: RunTab,
    pid: number,
    root: string,
    known: number[],
  ) => void = startCloser,
  wait: {
    /** When the opener's record is due by (epoch ms); null when none is expected. */
    until: number | null;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    table?: RunTabDeps["table"];
  } = {
    until: pendingUntil(),
    now: currentMs,
    sleep: (ms) => new Promise((settle) => setTimeout(settle, ms)),
  },
): Promise<string | null> {
  const table = wait.table ?? ((sec?: number) => processTable(sec));
  const find = async (): Promise<
    { tab: RunTab; known: number[] } | "unreadable" | undefined
  > => {
    const candidates = readRunTabs(root).filter(
      (t) => t.shellPid === self.ppid,
    );
    if (candidates.length === 0) return undefined;
    const rows = await table(TABLE_CALL_SEC);
    if (rows === null) return "unreadable";
    const shell = rows.find((row) => row.pid === self.ppid);
    const tab = candidates.find((t) => t.shellStart === shell?.start);
    return tab === undefined ? undefined : { tab, known: childPids(tab, rows) };
  };
  let found = await find();
  // The opener records the tab after Orca has started the run, so a run that
  // ends quickly can get here first; wait for the record when one is coming.
  while (
    found === undefined &&
    wait.until !== null &&
    wait.now() < wait.until
  ) {
    await wait.sleep(POLL_MS);
    found = await find();
  }
  if (found === undefined) return null;
  if (found === "unreadable")
    return "a run tab stays open: the process table could not be read";
  const { tab, known } = found;
  const named = `run tab ${tab.handle} (${tab.title})`;
  if (!closes) return `${named} stays open: the run ended needing a person`;
  try {
    start(tab, self.pid, root, known);
  } catch (error) {
    return `${named} stays open: its closer did not start (${error instanceof Error ? error.message : String(error)})`;
  }
  return `${named} closes once this run has exited`;
}

/** How long the closer waits for the run to exit and its shell to settle. */
const CLOSER_WAIT_MS = 15_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

function childPids(tab: RunTab, rows: ProcessRow[]): number[] {
  return rows
    .filter((row) => row.ppid === tab.shellPid && !row.stat.startsWith("Z"))
    .map((row) => row.pid);
}

/**
 * The detached closer: wait for `pid` to exit, then close the tab once its
 * shell is idle. `known` is the shell's children when the run was ending, so
 * a child of the shell outside it is a person's new work: the closer stops
 * there and leaves the tab.
 */
async function closeAfterExit(
  handle: string,
  pid: number,
  known: ReadonlySet<number>,
  deps: RunTabDeps,
  isAlive: (pid: number) => boolean = alive,
): Promise<CloseOutcome | "unrecorded"> {
  const tab = readTab(tabFile(deps.root, handle));
  if (tab === null) return "unrecorded";
  const deadline = deps.now() + CLOSER_WAIT_MS;
  while (isAlive(pid) && deps.now() < deadline) await deps.sleep(POLL_MS);
  for (;;) {
    const outcome = await closeRunTab(tab, deps, undefined, known);
    if (outcome === "reused") return "busy";
    if (outcome !== "busy" || deps.now() >= deadline) return outcome;
    await deps.sleep(POLL_MS);
  }
}

async function closerMain(): Promise<number> {
  const [verb, handle, pid, known = ""] = process.argv.slice(2);
  const knownPids = known === "" ? [] : known.split(",").map(Number);
  if (
    verb !== "close" ||
    !handle ||
    !Number.isSafeInteger(Number(pid)) ||
    !knownPids.every(Number.isSafeInteger)
  ) {
    console.error("usage: orca-tabs.ts close <handle> <pid> [<known pid>,...]");
    return 2;
  }
  const outcome = await closeAfterExit(
    handle,
    Number(pid),
    new Set(knownPids),
    defaultRunTabDeps(),
  );
  console.error(
    `${currentIso()} run tab ${handle}: ${typeof outcome === "string" ? outcome : outcome.failed}`,
  );
  return outcome === "closed" || outcome === "gone" ? 0 : 1;
}

if (import.meta.main) runMain("orca-tabs.ts", closerMain);
