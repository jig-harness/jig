// Scope: the machine files an install or an upgrade refreshes once the record
// is in force, in one step both share: the `gc` job's program, the `jig`
// command with its launcher copy, and the Codex turn-budget hook. A failure
// here is a reported result, never a failed install: the installed set is
// already the tested one.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { exclusiveInstallLock } from "../../../plugin/shared/gc-lock.ts";
import { refreshCodexHook } from "./codex-hook.ts";
import { refreshGcJob } from "./gc/refresh-job.ts";
import { type MachineResult, refreshCommand } from "./path-command.ts";
import type { InstallationRecord } from "./record.ts";

export interface MachineRefresh {
  /** The Jig home the install wrote to. */
  readonly home: string;
  /** The record that is now in force. */
  readonly record: InstallationRecord;
  /** The Bun the `jig` command should run, when the install was asked to write it. */
  readonly bun?: string | undefined;
  /** Whether this install is still the one the record names, checked under the lock. */
  readonly stillCurrent: () => boolean;
}

/** Whether `home` is the user's own `~/.jig`, which the command and the hook belong to. */
export const isDefaultHome = (home: string): boolean =>
  resolve(home) === join(homedir(), ".jig");

const failure = (target: string, error: unknown): MachineResult => ({
  target,
  outcome: "failed",
  detail: error instanceof Error ? error.message : String(error),
});

/** Runs one refresh under the lock installs and removals take; a throw is a failed result. */
async function guarded(
  target: string,
  refresh: () => MachineResult | Promise<MachineResult>,
): Promise<MachineResult> {
  try {
    return await exclusiveInstallLock(async () => refresh());
  } catch (error) {
    return failure(target, error);
  }
}

const trial = (target: string): MachineResult => ({
  target,
  outcome: "skipped",
  detail: "a trial install under another Jig home leaves it alone",
});

/** The command: this user's own, or any with `--bun` written for this Jig home. */
function commandStep(request: MachineRefresh): Promise<MachineResult> {
  const { home, bun } = request;
  return isDefaultHome(home) || bun !== undefined
    ? guarded("jig command", () => refreshCommand(home, bun))
    : Promise.resolve(trial("jig command"));
}

/** The Codex hook, from the verified recorded plugin of the `codex` tool. */
function hookStep(request: MachineRefresh): Promise<MachineResult> {
  const target = "codex turn-budget hook";
  const codex = request.record.tools.find((tool) => tool.id === "codex");
  if (!isDefaultHome(request.home)) return Promise.resolve(trial(target));
  if (codex === undefined)
    return Promise.resolve({
      target,
      outcome: "skipped",
      detail: "codex is not among the recorded tools",
    });
  return guarded(target, () =>
    refreshCodexHook({ pluginHooks: join(codex.pluginRoot, "hooks") }),
  );
}

/** Refreshes every machine file; one result for each, in a fixed order. */
export async function refreshMachineFiles(
  request: MachineRefresh,
): Promise<MachineResult[]> {
  let job: MachineResult;
  try {
    job = await refreshGcJob(request.record.harness.path, request.stillCurrent);
  } catch (error) {
    job = failure("jig-gc job", error);
  }
  return [job, await commandStep(request), await hookStep(request)];
}

/** One result for people: `target: outcome (detail)`. */
export const formatResult = (result: MachineResult): string =>
  `${result.target}: ${result.outcome}${result.detail === "" ? "" : ` (${result.detail})`}`;
