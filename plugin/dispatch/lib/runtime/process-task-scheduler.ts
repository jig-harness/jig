/**
 * The process runtime's job on native Windows: one Task Scheduler task per
 * run, in the `\Jig\` task folder, defined by a task file written to the
 * run's private directory and started once on demand.
 *
 * The task runs as the user the tick runs as, the selected account on
 * Windows, named by its security identifier, with the `InteractiveToken`
 * logon type: the run gets the token of that user's logged-on session, as a
 * program the person starts does. Windows has no installed tick job, so the
 * tick runs from a person's own command in their logged-on session, and that
 * session is there whenever a run is submitted. The token carries the user's
 * network credentials and opens the user's protected stores (Windows
 * Credential Manager, where git's and the forge's command line usually keep
 * their credentials), and registering the task needs no password and no
 * right a standard user lacks. The `S4U` logon type would run the task with
 * nobody logged on, but needs the "Log on as a batch job" right, has no
 * network credentials and cannot open those stores; a stored password is not
 * an option. A run is a session's own: it ends when that user logs off.
 *
 * The task has no trigger, no run-time limit (`PT0S`), ignores a second
 * start while one runs, and runs on battery. Task Scheduler expands
 * `%NAME%` in a task's command, arguments and working directory, and offers
 * no escape for `%`, so a run whose command line holds one is refused.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { run } from "../../../shared/proc.ts";
import {
  windowsPowerShell,
  windowsSystemRoot,
} from "../../../shared/windows-cwd.ts";
import { currentMs } from "../../../shared/time.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import { diagnostic, stepFailure } from "./process-diagnostic.ts";

/** The task folder every run's task is in. */
const TASK_FOLDER = "\\Jig\\";

/** A job name the task's path, and the PowerShell that looks it up, can carry as it is. */
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

/** The task's full path: the folder and the job's name. */
export function scheduledTaskPath(job: string): string {
  return `${TASK_FOLDER}${job}`;
}

/**
 * One argument quoted as Windows programs split a command line
 * (`CommandLineToArgvW` and the C runtime): quoted when it is empty or holds
 * a space, tab, newline or quote; a quote escaped with a backslash; the
 * backslashes before a quote, or before the closing quote, doubled.
 */
export function windowsArgument(arg: string): string {
  if (arg !== "" && !/[ \t\n\v"]/.test(arg)) return arg;
  let quoted = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      slashes++;
      continue;
    }
    quoted +=
      ch === '"'
        ? `${"\\".repeat(slashes * 2 + 1)}"`
        : `${"\\".repeat(slashes)}${ch}`;
    slashes = 0;
  }
  return `${quoted}${"\\".repeat(slashes * 2)}"`;
}

/** Arguments joined into one Windows command line. */
export function windowsCommandLine(args: readonly string[]): string {
  return args.map(windowsArgument).join(" ");
}

function xml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface ScheduledTaskDefinition {
  /** The user the task runs as: a security identifier (`S-1-5-21-…`). */
  user: string;
  /** The run's command line, program first. */
  argv: readonly string[];
  workingDirectory: string;
  description: string;
}

/** The task's definition in Task Scheduler's XML schema, or why Task Scheduler could not run it as given. */
export function scheduledTaskXml(
  task: ScheduledTaskDefinition,
): Outcome<string, "unsafe-command"> {
  const [command, ...args] = task.argv;
  if (command === undefined || command === "")
    return failed("unsafe-command", "the run has no command");
  if ([...task.argv, task.workingDirectory].some((part) => part.includes("%")))
    return failed(
      "unsafe-command",
      "the run's command line holds %, which Task Scheduler would expand as a variable",
    );
  return ok(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xml(task.description)}</Description>
  </RegistrationInfo>
  <Principals>
    <Principal id="Run">
      <UserId>${xml(task.user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Run">
    <Exec>
      <Command>${xml(command)}</Command>
      <Arguments>${xml(windowsCommandLine(args))}</Arguments>
      <WorkingDirectory>${xml(task.workingDirectory)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`);
}

/** The security identifier `whoami /user /fo csv /nh` printed, or `null`. */
export function parseWhoamiSid(output: string): string | null {
  return /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(output)?.[1] ?? null;
}

function systemTool(name: string): string {
  return win32.join(windowsSystemRoot(), "System32", name);
}

/** The user the tick runs as, by security identifier. */
export async function currentUserSid(
  timeoutSec: number,
): Promise<Outcome<string, "unknown-user">> {
  const done = await run(
    [systemTool("whoami.exe"), "/user", "/fo", "csv", "/nh"],
    {
      timeoutSec,
    },
  );
  const sid = done.code === 0 ? parseWhoamiSid(done.stdout) : null;
  return sid === null
    ? failed(
        "unknown-user",
        stepFailure(
          "service submission",
          "the user to run the task as could not be read",
          diagnostic(done.stderr || done.stdout),
        ),
      )
    : ok(sid);
}

/** The commands that register the task from its file and start it. */
export interface ScheduledTaskCommands {
  create: string[];
  start: string[];
  /** The task's full path, for its retirement. */
  path: string;
}

/**
 * Write the task's file to `directory` (UTF-16 with a byte-order mark, the
 * encoding its declaration names) and give the commands that register and
 * start it.
 */
export function writeScheduledTask(
  job: string,
  directory: string,
  task: ScheduledTaskDefinition,
): Outcome<ScheduledTaskCommands, "unsafe-command"> {
  if (!SAFE_NAME.test(job))
    return failed("unsafe-command", `the job name ${job} is not a task name`);
  const definition = scheduledTaskXml(task);
  if (!definition.ok) return definition;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "run.xml");
  writeFileSync(file, Buffer.from(`\ufeff${definition.value}`, "utf16le"), {
    mode: 0o600,
  });
  const path = scheduledTaskPath(job);
  const schtasks = systemTool("schtasks.exe");
  return ok({
    create: [schtasks, "/Create", "/XML", file, "/TN", path, "/F"],
    start: [schtasks, "/Run", "/TN", path],
    path,
  });
}

/** PowerShell's exit status when the task is not registered. */
const TASK_ABSENT = 3;

/**
 * Whether the task is registered: exit 0 when it is, `TASK_ABSENT` when
 * Task Scheduler reports no such task (by the error's category, not its
 * wording), anything else when that cannot be told.
 */
export function taskPresenceCommand(job: string): string[] {
  return [
    windowsPowerShell(),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `$ErrorActionPreference = 'Stop'; try { $null = Get-ScheduledTask -TaskPath '${TASK_FOLDER}' -TaskName '${job}'; exit 0 } catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { exit ${TASK_ABSENT} }; [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`,
  ];
}

/** The task's last result as Task Scheduler reports it, or `null`. */
export async function scheduledTaskResult(
  job: string,
  timeoutSec: number,
): Promise<string | null> {
  if (!SAFE_NAME.test(job)) return null;
  const read = await run(
    [
      windowsPowerShell(),
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-ScheduledTaskInfo -TaskPath '${TASK_FOLDER}' -TaskName '${job}' -ErrorAction Stop).LastTaskResult`,
    ],
    { timeoutSec },
  );
  const said = read.stdout.trim();
  return read.code === 0 && !read.timedOut && /^\d+$/.test(said) ? said : null;
}

/**
 * Remove a completed run's task. A task Task Scheduler no longer holds is
 * already retired; the check reads that from the lookup's exit status, and
 * a task that is still registered keeps the delete's own diagnostic.
 */
export async function retireScheduledTask(
  job: string,
  timeoutSec: number,
  omit: readonly string[] = [],
  signal?: AbortSignal,
): Promise<string | null> {
  if (!SAFE_NAME.test(job))
    return stepFailure(
      "job retirement",
      `the job name ${job} is not a task name`,
    );
  const stopped = stepFailure(
    "job retirement",
    "retiring the scheduled task was stopped",
  );
  if (signal?.aborted) return stopped;
  const deadline = currentMs() + timeoutSec * 1000;
  const removed = await run(
    [
      systemTool("schtasks.exe"),
      "/Delete",
      "/TN",
      scheduledTaskPath(job),
      "/F",
    ],
    { timeoutSec },
  );
  if (removed.code === 0 && !removed.timedOut) return null;
  const said = diagnostic(removed.stderr || removed.stdout, omit);
  const exit = removed.timedOut ? "no answer" : `exit ${removed.code}`;
  const remainingMs = deadline - currentMs();
  if (remainingMs <= 0)
    return stepFailure(
      "job retirement",
      "the completed scheduled task could not be removed and its absence could not be confirmed before the deadline",
      said,
    );
  if (signal?.aborted) return stopped;
  const probe = await run(taskPresenceCommand(job), {
    timeoutSec: Math.max(0.001, remainingMs / 1000),
  });
  if (probe.code === TASK_ABSENT && !probe.timedOut) return null;
  if (probe.code === 0 && !probe.timedOut)
    return stepFailure(
      "job retirement",
      `the completed scheduled task could not be removed (${exit})`,
      said,
    );
  const checked = probe.timedOut ? "no answer" : `exit ${probe.code}`;
  return stepFailure(
    "job retirement",
    `the completed scheduled task could not be removed (${exit}) nor its absence confirmed (lookup: ${checked})`,
    diagnostic(`${said} ${probe.stderr}`, omit),
  );
}
