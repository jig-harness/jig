/**
 * Arming a drive: which way it starts, the command that starts it, and, in
 * a terminal tab, whether it started. `arm-drive.ts` is the command line;
 * `/jig:do-item`'s § Arm the drive and `/jig:drive-pr`'s § Arm both call it,
 * so the two entry points arm alike.
 *
 * The way, `do_item.arm_drive` (or `--mode`):
 *
 *   auto        a terminal tab of the PR's workspace where the session can
 *               open one (Orca), else the session's background execution
 *   tab         a terminal tab, or a failure that says why not
 *   background  the session's background execution, as before tabs
 *   print       the command only, for a person to run
 *
 * The pass command is the session's own agent tool's documented one
 * (`pass-command.ts`): Claude Code's in a Claude Code session, Codex's in a
 * Codex session, OpenCode's in an OpenCode session, with the bypass only on
 * a host that set `drive.codex_bypass`. Claude Code's and Codex's carry the
 * extra arguments of their own tool (`pass-args.ts`): Claude Code's before
 * `-p`, Codex's before the prompt; OpenCode's carry none. Each uses a tab
 * where available, otherwise the session's managed background execution,
 * except a harness that runs only under a provider account (OpenCode),
 * which never arms in a tab: the tab's fresh shell would drop the launch's
 * provider pin, directories and key. A session no harness can be read for
 * prints Claude Code's command only: a guessed one for another agent tool
 * is worse than one left for a person to run.
 *
 * In a tab the drive outlives the session and has a window a person can
 * watch, and the session that implemented the item ends without a drive
 * running beside it. The tab is a fresh login shell of the user's: `bun`,
 * the agent's CLI and its account come from it, not from the session. The
 * tab only starts the drive: the command it types is the one this module
 * builds, quoted for a POSIX shell. On a Windows host Orca's tab can be
 * `cmd.exe` or PowerShell, which that quoting is not written for, so a
 * Windows host opens no tab. Under `auto` a tab that cannot be opened, or
 * whose drive `drives.ts` does not list in time, falls back to the
 * background, saying why (a drive the tab did start refuses the second on
 * its lock); under `tab` that is the answer. The tab is recorded as a run
 * tab (`shared/orca-tabs.ts`): the drive closes it when it ends with nothing
 * for a person, and arming the PR again closes its earlier idle run tabs.
 * Since the tab's shell does not inherit the session's `JIG_LAUNCH`, a
 * dispatched session's tab carries that launch as `JIG_DISPATCHED_FROM`
 * (`dispatchedFromEnv`), so the drive's passes know they were dispatched.
 */
import { isAbsolute } from "node:path";
import { driveScript, scriptArgv } from "./scripts.ts";
import { shellQuote } from "../../../../../../plugin/shared/cli.ts";
import { sessionOverrides } from "../../../shared/session-overrides.ts";

import { detectHarness } from "../../../../../../plugin/shared/harness.ts";
import {
  type OrcaRunner,
  orcaFailure,
  orcaResult,
  orcaTabCommand,
} from "../../../../../../plugin/shared/orca.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { driveTs, drives } from "./driver/paths.ts";
import type { HarnessName } from "../../../../../../plugin/shared/agent-harness/index.ts";
import type { ArmDriveMode } from "../../../../../../plugin/shared/drive/overlay.ts";
import { codexPermission, type PassArgs, permissionMode } from "./pass-args.ts";
import { launchProofWords } from "../../../local/launch-proof.ts";
import { runTabEnv } from "../../../shared/orca-tabs.ts";
import {
  DISPATCHED_FROM_VARIABLE,
  dispatchedFrom,
} from "../../../../../../plugin/shared/launched-session.ts";
import {
  defaultHarness,
  harnessFor,
  harnessOfRuntime,
} from "../../../../../../plugin/shared/agent-harness/index.ts";
import { passPrompt } from "./pass-command.ts";
import { withHarnessModel } from "./pass-model.ts";
import { boundedRealpath } from "./status/pre-report.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import { startDetachedDrive } from "./detached-drive.ts";

type Env = Record<string, string | undefined>;

/** The model a drive's passes run on and where it came from; `null` when the pass command's tool decides. */
export interface ArmModel {
  model: string | null;
  source: string;
}

/**
 * The agent tool whose pass command a session arms: Claude Code's in a
 * Claude Code session, Codex's in a Codex session; `null` for any other.
 */
export function sessionVendor(env: Env): HarnessName | null {
  return harnessOfRuntime(detectHarness(env)?.name)?.name ?? null;
}

/** The way a drive is armed once the setting meets the session. */
export type ArmWay = "tab" | "background" | "print";

/** What the caller asked for. */
export interface ArmRequest {
  pr: string;
  /** The working tree the drive runs in. */
  tree: string;
  /**
   * Drive flags for `drive.ts`, before its `--`: `--max-rounds N` and the
   * like, and `--pass-model` or `--pass-args` when the caller names the
   * model or the extra pass arguments, so the driver log says they came from
   * there.
   */
  forward: string[];
  /** Use the level-1 loop instead of the full driver. */
  local?: boolean;
}

/**
 * A word of a command line, quoted so that a POSIX shell, PowerShell and
 * `cmd.exe` all read it back unchanged where they can: bare when it holds
 * only characters no shell treats specially, in double quotes when it holds
 * none of the characters a shell expands there, and otherwise in the single
 * quotes of the shell that reads it on `platform`: PowerShell's on Windows
 * (a doubled `'` inside), POSIX's elsewhere. `cmd.exe` reads neither.
 */
export function quoteWord(
  word: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (word !== "" && /^[A-Za-z0-9_\-./:=+@,]+$/.test(word)) return word;
  if (!/["$`\\!%\r\n]/.test(word)) return `"${word}"`;
  if (platform === "win32") return `'${word.replaceAll("'", "''")}'`;
  return shellQuote(word);
}

/** `argv` as one command line (`quoteWord` for each word, for `platform`'s shell). */
export function commandLine(
  argv: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  return argv.map((word) => quoteWord(word, platform)).join(" ");
}

/**
 * The pass command `vendor` runs on `model`: Claude Code's with `passArgs`
 * before its `-p`; Codex's with `-m` after `exec` (none when `model` is
 * `null`, so Codex's own configuration decides), the bypass when
 * `codexBypass` says the host opted in, and `passArgs` before the prompt.
 */
function passArgv(
  vendor: HarnessName,
  pr: string,
  model: string | null,
  passArgs: readonly string[],
  codexBypass: boolean,
): string[] {
  const harness = harnessFor(vendor);
  const pass = harness.passCommand({
    prompt: passPrompt(vendor, pr),
    bypass: harness.capabilities.bypassOptIn && codexBypass,
    hostArgs: passArgs,
  });
  return model === null ? pass : withHarnessModel(pass, model);
}

/**
 * The argument list that starts the drive: `drive.ts` in the tree, its pass
 * (`vendor`'s documented pass command) on `model`, with `passArgs` before a
 * Claude Code pass's `-p` or a Codex pass's prompt and, on a host that opted
 * in, a Codex pass's bypass.
 */
export function driveArgv(
  request: ArmRequest,
  model: string | null,
  passArgs: readonly string[] = [],
  vendor: HarnessName = defaultHarness().name,
  codexBypass = false,
): string[] {
  const { pr, tree, forward } = request;
  if (request.local === true) return localDriveArgv(request, model, vendor);
  return scriptArgv(
    driveTs,
    [
      pr,
      "--bots-only",
      ...forward,
      "--",
      ...passArgv(vendor, pr, model, passArgs, codexBypass),
    ],
    tree,
  );
}

function localDriveArgv(
  request: ArmRequest,
  model: string | null,
  vendor: HarnessName,
): string[] {
  const args = [request.pr, "--harness", vendor];
  if (model !== null) args.push("--model", model);
  for (const flag of ["--max-rounds", "--pass-args"]) {
    const value = request.forward.indexOf(flag);
    const word = value < 0 ? undefined : request.forward[value + 1];
    if (word !== undefined) args.push(flag, word);
  }
  return scriptArgv(driveScript("drive-local"), args, request.tree);
}

/** The commands a person uses on the drive: list the clone's drives, stop this one. */
function driveHandles(request: ArmRequest): {
  list: string;
  stop: string;
} {
  const list = scriptArgv(drives, [], request.tree);
  return {
    list: commandLine(list),
    stop: commandLine([...list, "--stop", request.pr]),
  };
}

/** The way chosen, and why; a tab carries Orca's command, a fallback says what was not done. */
export type WayChoice =
  | { way: "tab"; orca: string; reason: string }
  | { way: "background" | "print"; reason: string; fallback?: string };

/** Why a Windows host opens no tab. */
const WINDOWS_TAB =
  "on a Windows host Orca's tab can run cmd.exe or PowerShell, and the drive's command is quoted for a POSIX shell";

/** The tab, or on a Windows host the background (under `auto`) or a refusal (under `tab`). */
function tabOn(
  setting: "auto" | "tab",
  orca: string,
  platform: NodeJS.Platform,
): WayChoice | { error: string } {
  if (platform !== "win32")
    return { way: "tab", orca, reason: `arm_drive is ${setting}` };
  if (setting === "tab")
    return { error: `arm_drive is tab, but ${WINDOWS_TAB}` };
  return {
    way: "background",
    reason: "arm_drive is auto",
    fallback: `${WINDOWS_TAB}; arming in the background instead`,
  };
}

/** The way to arm, and why; `error` when the setting asks for what this session cannot do. */
export function chooseWay(
  setting: ArmDriveMode,
  env: Env,
  platform: NodeJS.Platform = process.platform,
): WayChoice | { error: string } {
  if (setting === "print")
    return { way: "print", reason: "arm_drive is print: the command only" };
  const vendor = sessionVendor(env);
  if (vendor === null)
    return {
      way: "print",
      reason: `the documented pass commands are the registered harnesses', and this session runs ${detectHarness(env)?.name ?? "no agent harness this can identify"}: Claude Code's command only, for a person to run`,
    };
  if (!harnessFor(vendor).capabilities.subscriptionLogin)
    return pinnedWay(setting, harnessFor(vendor).label);
  return tabOrBackground(setting, env, platform);
}

/** Why a harness that runs only under a provider account opens no tab. */
const PINNED_TAB =
  "runs only under a provider account, whose provider pin, directories and key a tab's fresh shell would drop";

/** The way to arm a harness that runs only under a provider account: in the background, which keeps the launch's environment, never a tab. */
function pinnedWay(
  setting: Exclude<ArmDriveMode, "print">,
  label: string,
): WayChoice | { error: string } {
  if (setting === "tab")
    return { error: `arm_drive is tab, but ${label} ${PINNED_TAB}` };
  return {
    way: "background",
    reason: `arm_drive is ${setting}`,
    ...(setting === "auto"
      ? { fallback: `${label} ${PINNED_TAB}; arming in the background` }
      : {}),
  };
}

/** The way to arm from a session that can open a tab or run in the background. */
function tabOrBackground(
  setting: Exclude<ArmDriveMode, "print">,
  env: Env,
  platform: NodeJS.Platform,
): WayChoice | { error: string } {
  const orca = orcaTabCommand(env);
  if (setting === "background")
    return { way: "background", reason: "arm_drive is background" };
  if (orca !== null) return tabOn(setting, orca, platform);
  if (setting === "tab")
    return {
      error:
        "arm_drive is tab, but this session cannot open a terminal tab: it does not run in an Orca terminal",
    };
  return {
    way: "background",
    reason: "arm_drive is auto, and this session cannot open a terminal tab",
  };
}

/** The arguments of Orca's call that opens the drive's tab in the tree's workspace. */
function tabArgs(request: ArmRequest, command: string): string[] {
  return [
    "terminal",
    "create",
    "--worktree",
    `path:${request.tree}`,
    "--title",
    tabTitle(request.pr),
    "--command",
    command,
    "--json",
  ];
}

export function tabTitle(pr: string): string {
  return `drive #${pr}`;
}

/** A live drive on the PR, as `drives.ts --json` lists it. */
export interface LiveDrive {
  pid: number | null;
  /** The working tree the claim names, which ties a row to the tree this arm launched in. */
  worktree: string | null;
  started: string | null;
  log: string | null;
  model: string | null;
  permissionMode: string | null;
  /** The live drive's own choice of targeted local checks; `null` when its claim records none. */
  targetedChecks: boolean | null;
  doctor: unknown;
}

/** What the tab flow needs from outside; tests replace each. */
export interface TabDeps {
  orca: OrcaRunner;
  /** The live drive on the PR, `null` for none, `"unreadable"` when the listing failed. */
  liveDrive: (
    request: ArmRequest,
    timeoutSec?: number,
  ) => Promise<LiveDrive | null | "unreadable">;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** How long to wait for the drive to be listed once the tab is open. */
  confirmMs: number;
  pollMs: number;
  /**
   * A path with its symbolic links resolved, `null` when it does not resolve
   * within `timeoutSec`; `boundedRealpath` unless a test replaces it.
   */
  realpath?: (path: string, timeoutSec: number) => Promise<string | null>;
  /**
   * Record the tab `terminal create` answered `result` for, so the drive
   * closes it when it ends, and close the PR's earlier run tabs; it never
   * fails the arm. Without it the tab is not recorded and stays open.
   */
  runTab?: (
    result: Record<string, unknown>,
    orca: string,
    request: ArmRequest,
  ) => Promise<void>;
}

/** How the tab flow ended. */
export type TabOutcome =
  | { status: "already-live"; drive: LiveDrive }
  | { status: "failed"; why: string }
  | { status: "armed"; terminal: string | null; drive: LiveDrive }
  | { status: "unconfirmed"; terminal: string | null; tail: string[] };

/** A clock skew allowance between the tab's start and the drive's claim. */
const STARTED_SLACK_MS = 5_000;

/** The terminal handle in a `terminal create` result. */
function terminalHandle(result: Record<string, unknown>): string | null {
  const nested = isRecord(result.terminal) ? result.terminal.handle : undefined;
  for (const handle of [nested, result.handle])
    if (typeof handle === "string" && handle !== "") return handle;
  return null;
}

/** The last lines the tab printed, best effort. */
async function tabTail(
  orca: string,
  handle: string,
  deps: TabDeps,
): Promise<string[]> {
  const done = await deps.orca(orca, [
    "terminal",
    "read",
    "--terminal",
    handle,
    "--limit",
    "40",
    "--json",
  ]);
  const terminal = orcaResult(done)?.terminal;
  const tail = isRecord(terminal) ? terminal.tail : undefined;
  return Array.isArray(tail)
    ? tail.filter((line): line is string => typeof line === "string")
    : [];
}

/** Record the opened tab through `deps.runTab`; a failure is reported and never stops the arm. */
async function recordTabSafely(
  deps: TabDeps,
  result: Record<string, unknown>,
  orca: string,
  request: ArmRequest,
): Promise<void> {
  try {
    await deps.runTab?.(result, orca, request);
  } catch (error) {
    console.error(
      `arm: the drive's tab is not recorded and stays open (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * Whether the `claimed` worktree is `tree`. A relative or empty claim names no
 * place, since it would resolve against this process's own directory. Two
 * spellings are resolved only within what is left until `deadline`: a path on
 * a stalled mount must not hold the arm past its confirmation window.
 */
async function claimsTree(
  claimed: string | null,
  tree: string,
  deadline: number,
  deps: TabDeps,
): Promise<boolean> {
  if (claimed === null || !isAbsolute(claimed)) return false;
  if (claimed === tree) return true;
  const left = deadline - deps.now();
  if (left <= 0) return false;
  const realpath = deps.realpath ?? boundedRealpath;
  const [from, to] = await Promise.all([
    realpath(claimed, left / 1000),
    realpath(tree, left / 1000),
  ]);
  return from !== null && from === to;
}

type LaunchedDrive = Pick<Bun.Subprocess, "pid" | "exitCode" | "signalCode">;

function exited(child?: LaunchedDrive): boolean {
  return (
    child !== undefined &&
    (child.exitCode !== null || child.signalCode !== null)
  );
}

function matchesLaunch(
  drive: LiveDrive | null | "unreadable",
  opened: number,
  child?: LaunchedDrive,
): drive is LiveDrive {
  return (
    drive !== null &&
    drive !== "unreadable" &&
    (child === undefined || drive.pid === child.pid) &&
    parseMs(drive.started ?? "") >= opened - STARTED_SLACK_MS
  );
}

/**
 * Confirm a new claim in the requested tree within the launch window.
 * If the arm requested a targeted-checks choice, give the claim time to show it.
 */
async function awaitDrive(
  request: ArmRequest,
  opened: number,
  deps: TabDeps,
  child?: LaunchedDrive,
): Promise<LiveDrive | null> {
  const deadline = opened + deps.confirmMs;
  const wantsChoice = targetedAsked(request.forward) !== null;
  let matched: LiveDrive | null = null;
  for (;;) {
    const left = deadline - deps.now();
    if (left <= 0 || exited(child)) return matched;
    const drive = await deps.liveDrive(request, Math.ceil(left / 1000));
    if (
      matchesLaunch(drive, opened, child) &&
      (await claimsTree(drive.worktree, request.tree, deadline, deps))
    ) {
      matched = drive;
      if (!wantsChoice || drive.targetedChecks !== null) return drive;
    }
    if (deadline - deps.now() <= 0) return matched;
    await deps.sleep(deps.pollMs);
  }
}

/**
 * Open the drive's tab and wait, polling up to `confirmMs`, until the
 * clone's drives list a drive on the PR that started after the tab opened.
 * A drive already live on the PR opens no tab: the new one would only meet
 * its lock.
 */
export async function armInTab(
  orca: string,
  request: ArmRequest,
  command: string,
  deps: TabDeps,
): Promise<TabOutcome> {
  const before = await deps.liveDrive(request);
  if (before === "unreadable")
    return {
      status: "failed",
      why: "drives.ts could not be read, so a drive already live on the PR cannot be ruled out; no tab opened",
    };
  if (before !== null) return { status: "already-live", drive: before };
  const opened = deps.now();
  const done = await deps.orca(orca, tabArgs(request, command));
  const result = orcaResult(done);
  if (result === null)
    return {
      status: "failed",
      why: `orca terminal create failed ${orcaFailure(done)}`,
    };
  const terminal = terminalHandle(result);
  await recordTabSafely(deps, result, orca, request);
  const drive = await awaitDrive(request, opened, deps);
  if (drive !== null) return { status: "armed", terminal, drive };
  const tail = terminal === null ? [] : await tabTail(orca, terminal, deps);
  return { status: "unconfirmed", terminal, tail };
}

/** The live PR row for `pr` in `drives.ts --json`'s output; `null` for none. */
export function liveDriveIn(json: unknown, pr: string): LiveDrive | null {
  const rows = isRecord(json) && Array.isArray(json.rows) ? json.rows : [];
  for (const row of rows) {
    if (!isRecord(row) || row.kind !== "pr" || row.key !== pr) continue;
    if (row.state !== "live") continue;
    const diag = isRecord(row.diag) ? row.diag : {};
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    return {
      pid: typeof row.pid === "number" ? row.pid : null,
      worktree: text(diag.worktree),
      started: text(diag.started),
      log: text(diag.log),
      model: text(diag.model),
      permissionMode: text(diag.permissionMode),
      targetedChecks:
        typeof diag.targetedChecks === "boolean" ? diag.targetedChecks : null,
      doctor: row.doctor ?? null,
    };
  }
  return null;
}

/** The whole answer `arm-drive.ts` prints. */
export interface ArmReport {
  pr: string;
  /** `null` when the arm failed before it knew the tree. */
  tree: string | null;
  /** `null` when the setting could not be read. */
  armDrive: { value: ArmDriveMode; source: string } | null;
  way: ArmWay | null;
  /**
   * What the caller does next: `armed`, `unconfirmed` and `already-live`
   * after a launch; `finished` if a detached drive already exited successfully;
   * `spawn` (caller starts `command`); `print` (emit it only); `failed`.
   */
  status:
    | "armed"
    | "unconfirmed"
    | "already-live"
    | "finished"
    | "spawn"
    | "print"
    | "failed";
  reason: string;
  /** Set when `auto` meant a tab and the drive goes to the background instead: why. */
  fallback: string | null;
  /** `null` when the pass command's tool decides (a Codex pass with no model configured). */
  model: string | null;
  modelSource: string;
  /** The extra words the pass command carries before Claude Code's `-p` or Codex's prompt, and their source. */
  passArgs: string[];
  passArgsSource: string;
  /** The permission mode the pass runs in (`pass-args.ts`). */
  permissionMode: string;
  /** `null`, with `argv` empty, when the arm failed before it knew the tree. */
  command: string | null;
  argv: string[];
  tab: { title: string; terminal: string | null } | null;
  /** Console output from a detached launch, in the clone's state directory. */
  launchOutput?: string;
  /** The tab's last lines, when the drive did not show up. */
  tail: string[];
  drive: LiveDrive | null;
  handles: { list: string; stop: string } | null;
  /** The targeted local checks: what this request asked for, and what the drive runs with. */
  targetedChecks: TargetedChecksReport;
}

/**
 * What an arm says of the targeted local checks. `drive` is the choice a live
 * drive's own claim shows: the one this arm's tab started, or the one that
 * already held the pull request (the request did not apply). It is `null`
 * where no claim has shown one, which a driver's does only once it has
 * started: a request this arm only forwards takes effect with its driver, and
 * is refused with that driver when another drive holds the pull request.
 */
export interface TargetedChecksReport {
  asked: "opt-in" | "withdraw" | null;
  drive: boolean | null;
  source: string;
}

/** What `forward` asks of the targeted local checks. */
function targetedAsked(
  forward: readonly string[],
): TargetedChecksReport["asked"] {
  if (forward.includes("--targeted-checks")) return "opt-in";
  return forward.includes("--no-targeted-checks") ? "withdraw" : null;
}

/** When a forwarded request takes effect. */
const ONCE_HELD = "taken up by the driver as it starts";

/** The report's targeted-checks part for a request that has not met a live drive. */
function askedTargetedChecks(forward: readonly string[]): TargetedChecksReport {
  const asked = targetedAsked(forward);
  if (asked === null)
    return {
      asked,
      drive: null,
      source: "not asked; the drive keeps what it recorded, else off",
    };
  return asked === "opt-in"
    ? { asked, drive: null, source: `--targeted-checks, ${ONCE_HELD}` }
    : { asked, drive: null, source: `--no-targeted-checks, ${ONCE_HELD}` };
}

/** The report's targeted-checks part for a drive this arm started: its own claim's word once it shows one. */
function armedTargetedChecks(
  chosen: ArmReport,
  drive: LiveDrive,
): TargetedChecksReport {
  const asked = chosen.targetedChecks;
  return drive.targetedChecks === null
    ? asked
    : {
        ...asked,
        drive: drive.targetedChecks,
        source: "the drive's own claim",
      };
}

/** The report's targeted-checks part once a live drive already held the pull request: its choice, not the request's. */
function liveTargetedChecks(
  chosen: ArmReport,
  drive: LiveDrive,
): TargetedChecksReport {
  return {
    asked: chosen.targetedChecks.asked,
    drive: drive.targetedChecks,
    source:
      drive.targetedChecks === null
        ? "the live drive's claim shows no choice; this request did not apply to it"
        : "the live drive's own record; this request did not apply to it",
  };
}

/**
 * The report of an arm that failed before it decided: a setting, the model,
 * the extra pass arguments or the working tree could not be read. `command`
 * is built on `model` (the default where the configured one could not be
 * read) and `passArgs` (none where they could not be read) once the tree is
 * known, for `vendor`'s pass command (Claude Code's when none is named), with
 * a Codex pass's bypass only when `codexBypass` says the host opted in.
 */
export function failedReport(
  request: Omit<ArmRequest, "tree"> & { tree: string | null },
  setting: ArmReport["armDrive"],
  pass: {
    model: ArmModel;
    passArgs: PassArgs;
    vendor?: HarnessName;
    codexBypass?: boolean;
  },
  reason: string,
): ArmReport {
  const { model, passArgs } = pass;
  const vendor = pass.vendor ?? defaultHarness().name;
  const codexBypass = pass.codexBypass === true;
  const tree = request.tree;
  const known = tree === null ? null : { ...request, tree };
  const argv =
    known === null
      ? []
      : driveArgv(known, model.model, passArgs.words, vendor, codexBypass);
  const harness = harnessFor(vendor);
  const permission = harness.capabilities.permissionModes
    ? permissionMode([harness.program, ...passArgs.words])
    : codexPermission(
        passArgv(vendor, request.pr, null, passArgs.words, codexBypass),
      );
  return {
    pr: request.pr,
    tree,
    armDrive: setting,
    way: null,
    status: "failed",
    reason,
    fallback: null,
    model: model.model,
    modelSource: model.source,
    passArgs: passArgs.words,
    passArgsSource: passArgs.source,
    permissionMode: permission.mode ?? "default",
    command: known === null ? null : commandLine(argv),
    argv,
    tab: null,
    tail: [],
    drive: null,
    handles: known === null ? null : driveHandles(known),
    targetedChecks: askedTargetedChecks(request.forward),
  };
}

/**
 * The dispatched launch a tab's drive comes from, as the tab's
 * `KEY=value` word: none for a session nobody dispatched, whose drive keeps
 * the full gates.
 */
function dispatchedFromEnv(env: Env): string[] {
  const origin = dispatchedFrom(env);
  return origin === null ? [] : [`${DISPATCHED_FROM_VARIABLE}=${origin}`];
}

/** Everything the arm decides from, read before it acts. */
export interface ArmInputs {
  request: ArmRequest;
  setting: { value: ArmDriveMode; source: string };
  /** The model of the session's agent tool's pass (`sessionVendor(env)`; Claude Code's for any other session). */
  model: ArmModel;
  passArgs: PassArgs;
  /** Whether a Codex pass carries the bypass: the host's `drive.codex_bypass`. */
  codexBypass?: boolean;
  env: Env;
  platform?: NodeJS.Platform;
}

/** Decide, open a tab where that is the way, and report; exit 1 when the setting cannot be honoured. */
export async function arm(
  inputs: ArmInputs,
  deps: TabDeps,
): Promise<{ report: ArmReport; exit: number }> {
  const { request, setting, model, passArgs, env, codexBypass } = inputs;
  const vendor = sessionVendor(env) ?? defaultHarness().name;
  const base = failedReport(
    request,
    setting,
    { model, passArgs, vendor, codexBypass: codexBypass === true },
    "",
  );
  const choice = chooseWay(setting.value, env, inputs.platform);
  if ("error" in choice)
    return { report: { ...base, reason: choice.error }, exit: 1 };
  const chosen = { ...base, way: choice.way, reason: choice.reason };
  if (choice.way !== "tab")
    return {
      report: {
        ...chosen,
        status: choice.way === "print" ? "print" : "spawn",
        fallback: choice.fallback ?? null,
      },
      exit: 0,
    };
  const outcome = await armInTab(
    choice.orca,
    request,
    commandLine([
      ...sessionOverrides(env),
      ...runTabEnv(env),
      ...launchProofWords(env),
      ...dispatchedFromEnv(env),
      ...base.argv,
    ]),
    deps,
  );
  return tabReport(
    chosen,
    outcome,
    setting.value === "auto" &&
      !(request.local === true && outcome.status === "unconfirmed"),
  );
}

/**
 * `report` sent to the session's background execution instead of a tab, saying why.
 */
function fallBack(
  report: ArmReport,
  why: string,
): { report: ArmReport; exit: number } {
  return {
    report: {
      ...report,
      way: "background",
      status: "spawn",
      fallback: `${why}; arming in the background instead`,
    },
    exit: 0,
  };
}

/** Start a pickup's background drive and confirm only the claim of the PID we launched. */
export async function armDetached(
  decision: ArmReport,
  request: ArmRequest,
  deps: TabDeps,
): Promise<{ report: ArmReport; exit: number }> {
  const before = await deps.liveDrive(request);
  if (before === "unreadable")
    return detachedFailure(
      decision,
      "could not read drives.ts before starting the drive",
    );
  if (before !== null) return alreadyLive(decision, before);
  const opened = deps.now();
  const started = await startDetachedDrive(
    decision.argv,
    request.tree,
    request.pr,
  );
  if (!started.ok) return detachedFailure(decision, started.reason);
  const { child, output } = started;
  const chosen = { ...decision, launchOutput: output };
  const drive = await awaitDrive(request, opened, deps, child);
  if (child.exitCode === 0)
    return {
      report: {
        ...chosen,
        status: "finished",
        reason: "the detached drive already exited with code 0",
      },
      exit: 0,
    };
  if (exited(child))
    return detachedFailure(
      chosen,
      `the detached drive ended with ${child.signalCode ?? `exit ${child.exitCode}`}; see the arm output`,
    );
  if (drive === null)
    return {
      report: {
        ...chosen,
        status: "unconfirmed",
        reason: `started detached driver PID ${child.pid}, but drives.ts has not listed its claim`,
      },
      exit: 0,
    };
  return {
    report: {
      ...chosen,
      status: "armed",
      reason: "the detached drive holds the pull request",
      drive,
      targetedChecks: armedTargetedChecks(chosen, drive),
    },
    exit: 0,
  };
}

function detachedFailure(chosen: ArmReport, reason: string) {
  return { report: { ...chosen, status: "failed" as const, reason }, exit: 1 };
}

function alreadyLive(chosen: ArmReport, drive: LiveDrive) {
  return {
    report: {
      ...chosen,
      status: "already-live" as const,
      reason: "a drive already holds the pull request",
      drive,
      model: drive.model ?? "unknown",
      modelSource:
        drive.model === null
          ? "the live drive records no model"
          : "the live drive's own record, not this request",
      permissionMode: drive.permissionMode ?? "unknown",
      targetedChecks: liveTargetedChecks(chosen, drive),
    },
    exit: 0,
  };
}

/**
 * The report after a tab. Under `auto`, a tab that did not open, or whose
 * drive was not listed in time, falls back to the background: a drive the
 * tab did start holds the PR's lock, so the second refuses (exit `11`).
 */
function tabReport(
  chosen: ArmReport,
  outcome: TabOutcome,
  auto: boolean,
): { report: ArmReport; exit: number } {
  const tab = { title: tabTitle(chosen.pr), terminal: null };
  switch (outcome.status) {
    case "already-live":
      return alreadyLive(chosen, outcome.drive);
    case "armed":
      return {
        report: {
          ...chosen,
          status: "armed",
          tab: { ...tab, terminal: outcome.terminal },
          drive: outcome.drive,
          targetedChecks: armedTargetedChecks(chosen, outcome.drive),
        },
        exit: 0,
      };
    case "unconfirmed": {
      const seen = {
        ...chosen,
        tab: { ...tab, terminal: outcome.terminal },
        tail: outcome.tail,
      };
      if (auto)
        return fallBack(
          seen,
          "the tab opened, but drives.ts did not list its drive in time (tail has what the tab printed)",
        );
      return { report: { ...seen, status: "unconfirmed" }, exit: 0 };
    }
    case "failed":
      if (auto) return fallBack(chosen, outcome.why);
      return {
        report: { ...chosen, status: "failed", reason: outcome.why },
        exit: 1,
      };
  }
}
