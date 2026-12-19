/** Start a headless wrapper outside the scheduled tick's service. */
import { closeSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { detectScheduler } from "../../../runtime/scheduler.ts";
import { assertLinkedWorktree } from "../../../shared/orca-workspace/git.ts";
import {
  localContext,
  withLimit,
} from "../../../shared/orca-workspace/runner.ts";
import { currentMs } from "../../../shared/time.ts";
import { stateRoot } from "../../receipts.ts";
import { readRecord } from "../launches.ts";
import type { LaunchStage, RuntimeReceipt } from "./port.ts";
import {
  processEnvironment,
  type ProcessSettings,
  sessionLimitProperties,
} from "./process-environment.ts";
import {
  openProcessStartupLog,
  ensureProcessRunDirectory,
  processRunDirectory,
  readProcessStartupLog,
} from "./process-spool.ts";
import { credentialOnlyVariables } from "../../../shared/machine-file/credential-env.ts";
import { offerProcessRequest } from "./process-ipc.ts";
import {
  causeText,
  diagnostic,
  omissions,
  type ProcessStep,
  stepFailure,
} from "./process-diagnostic.ts";
import {
  launchdCommand,
  processJobName,
  submitServiceCommand,
} from "./process-service.ts";
import {
  currentUserSid,
  scheduledTaskResult,
  writeScheduledTask,
} from "./process-task-scheduler.ts";

const BUNFIG = resolve(import.meta.dir, "../../bunfig.toml");
const RUN = resolve(import.meta.dir, "../../run.ts");

async function detached(
  id: string,
  argv: string[],
  timeoutMs: number,
): Promise<RuntimeReceipt> {
  const log = openProcessStartupLog(id);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(argv[0] as string, argv.slice(1), {
      cwd: import.meta.dir,
      detached: true,
      env: {},
      stdio: ["ignore", "ignore", log],
    });
  } finally {
    closeSync(log);
  }
  child.unref();
  return new Promise((settle) => {
    const timer = setTimeout(
      () =>
        settle({
          ok: false,
          lost: true,
          detail: stepFailure(
            "service submission",
            "the process launcher did not answer within its deadline",
          ),
        }),
      timeoutMs,
    );
    const finish = (receipt: RuntimeReceipt) => {
      clearTimeout(timer);
      settle(receipt);
    };
    child.once("spawn", () =>
      finish({ ok: true, detail: "started a detached process session" }),
    );
    child.once("error", (error) =>
      finish({
        ok: false,
        detail: stepFailure(
          "service submission",
          "the detached process could not start",
          causeText(error),
        ),
      }),
    );
  });
}

/**
 * What to say of a wrapper that left no startup log. Task Scheduler keeps no
 * standard error, only the task's last result, which retiring the task
 * discards, so it is read here.
 */
async function silentStartup(id: string): Promise<string> {
  if (process.platform !== "win32")
    return "the run's startup log or the service manager's journal has the wrapper's own diagnostic";
  const result = await scheduledTaskResult(processJobName(id), 15);
  return result === null
    ? "Task Scheduler keeps no standard error, and the task's last result did not read"
    : `Task Scheduler keeps no standard error; the task's last result is ${result}`;
}

/**
 * Register the run's Task Scheduler task and start it, each step within
 * what is left of `timeoutMs`. The run's environment reaches it through its
 * request alone: the task starts with the user's own environment, never the
 * tick's. A task whose start failed stays registered, with no trigger to
 * start it again, until the run's end retires it, as a launchd job does.
 */
async function scheduledRun(
  id: string,
  argv: string[],
  timeoutMs: number,
  omit: readonly string[],
): Promise<RuntimeReceipt> {
  const until = currentMs() + timeoutMs;
  const user = await currentUserSid(Math.max(1, Math.ceil(timeoutMs / 1000)));
  if (!user.ok) return { ok: false, detail: user.failure.reason };
  const task = writeScheduledTask(processJobName(id), processRunDirectory(id), {
    user: user.value,
    argv,
    workingDirectory: import.meta.dir,
    description: `Jig dispatch run ${id}`,
  });
  if (!task.ok)
    return {
      ok: false,
      detail: stepFailure("service submission", task.failure.reason),
    };
  let receipt: RuntimeReceipt = { ok: false, detail: "" };
  // No change to Task Scheduler starts once the deadline has passed.
  for (const command of [task.value.create, task.value.start]) {
    const left = until - currentMs();
    if (left <= 0)
      return {
        ok: false,
        detail: stepFailure(
          "service submission",
          "the launch deadline passed before the task was started",
        ),
      };
    receipt = await submitServiceCommand(command, id, left, omit);
    if (!receipt.ok) break;
  }
  return receipt;
}

/** Start the run as the host's service manager keeps runs: a Task Scheduler task on Windows, else what `detectScheduler` finds. */
export function submitProcessRun(
  id: string,
  argv: string[],
  timeoutMs: number,
  omit: readonly string[],
  settings: ProcessSettings = { envKeep: [] },
): Promise<RuntimeReceipt> {
  return process.platform === "win32"
    ? scheduledRun(id, argv, timeoutMs, omit)
    : submit(id, argv, timeoutMs, omit, settings);
}

async function submit(
  id: string,
  argv: string[],
  timeoutMs: number,
  omit: readonly string[],
  settings: ProcessSettings,
): Promise<RuntimeReceipt> {
  const scheduler = detectScheduler();
  if (scheduler.ok && scheduler.value === "cron")
    return detached(id, argv, timeoutMs);
  // systemd opens StandardError before it starts the wrapper, unlike the
  // bootstrap paths that create the spool after launch.
  if (scheduler.ok && scheduler.value === "systemd")
    ensureProcessRunDirectory(id);
  const clean = ["/usr/bin/env", "-i", ...argv];
  const command =
    scheduler.ok && scheduler.value === "launchd"
      ? launchdCommand(id, clean)
      : scheduler.ok && scheduler.value === "systemd"
        ? [
            "/usr/bin/systemd-run",
            "--user",
            `--unit=${processJobName(id)}`,
            "--collect",
            "--property=Type=exec",
            ...sessionLimitProperties(settings),
            `--property=StandardError=file:${join(processRunDirectory(id), "output.log")}`,
            "--",
            ...clean.map((arg) => arg.replace(/\$/g, () => "$$")),
          ]
        : null;
  if (command === null)
    return {
      ok: false,
      detail: stepFailure(
        "service submission",
        "no process service manager is supported on this host",
        scheduler.ok ? "" : diagnostic(scheduler.failure.reason),
      ),
    };
  return submitServiceCommand(command, id, timeoutMs, omit);
}

export async function launchProcess(
  workspace: { path: string },
  stage: LaunchStage,
  account: string,
  token: string,
  settings: ProcessSettings,
  timeoutMs: number,
): Promise<RuntimeReceipt> {
  if (stage.kind !== "headless")
    return {
      ok: false,
      detail: "the process runtime does not run interactive sessions",
    };
  // What a throw interrupted, and what its diagnostic must not carry.
  let step: ProcessStep = "workspace check";
  let omit: readonly string[] = [token];
  try {
    const until = currentMs() + timeoutMs;
    assertLinkedWorktree(
      withLimit(
        localContext(() => undefined),
        timeoutMs,
      ),
      workspace.path,
      "launch a process session",
    );
    step = "launch record check";
    const record = readRecord(stage.record);
    if (
      record?.runtime !== "process" ||
      record.token !== token ||
      record.account !== account ||
      record.workspace?.path !== workspace.path
    )
      return {
        ok: false,
        detail: stepFailure(
          step,
          "the process launch does not match its record",
        ),
      };
    step = "request preparation";
    omit = omissions(undefined, token, record.configDir);
    const env = {
      ...processEnvironment(
        process.env,
        settings,
        record,
        record.id,
        record.provider,
      ),
      // A provider account's wrapper resolves its credential with these; its pass never gets them.
      ...(record.provider === undefined
        ? {}
        : credentialOnlyVariables(process.env, settings.credentialEnv ?? [])),
    };
    omit = omissions(env, token, record.configDir);
    const request = await offerProcessRequest(
      { id: record.id, token, workspace: workspace.path, env },
      Math.max(1, until - currentMs()),
    );
    if (!request.ok) return { ok: false, detail: request.failure.reason };
    try {
      step = "service submission";
      const left = until - currentMs();
      if (left < 1)
        return {
          ok: false,
          detail: stepFailure(
            "request preparation",
            "the process request spent the launch deadline",
          ),
        };
      const argv = [
        process.execPath,
        "--no-env-file",
        `--config=${BUNFIG}`,
        RUN,
        "process-entry",
        request.value.address,
        record.id,
        stateRoot(),
      ];
      const submitted = await submitProcessRun(
        record.id,
        argv,
        left,
        omit,
        settings,
      );
      if (!submitted.ok) return submitted;
      step = "wrapper startup";
      if (await request.value.accepted) return submitted;
      return {
        ok: false,
        lost: true,
        detail: stepFailure(
          step,
          "the service manager acknowledged the run but the wrapper did not accept its request",
          readProcessStartupLog(record.id, omit) ||
            (await silentStartup(record.id)),
        ),
      };
    } finally {
      request.value.close();
    }
  } catch (error) {
    return { ok: false, detail: stepFailure(step, causeText(error, omit)) };
  }
}
