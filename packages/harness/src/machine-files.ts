// Scope: the machine files an install or an upgrade refreshes once the record
// is in force, in one step both share: the `gc` job's program, the `jig`
// command with its launcher copy, and the Codex turn-budget hook. The program
// that refreshes them is the one just installed, started as a child: what it
// writes (the launcher, the script's form, the hook's entry) is its own
// release's, where an upgrade runs the earlier release. A failure here is a
// reported result, never a failed install: the installed set is already the
// tested one.
import { join } from "node:path";
import { decodeJson, isRecord } from "../../../plugin/shared/guards.ts";
import { exclusiveInstallLock } from "./shared/gc-lock.ts";
import { run } from "../../../plugin/shared/proc.ts";
import { personEnv } from "./agent-env.ts";
import { CLIENTS_JOB_TARGET, refreshClientsJob } from "./clients/timer.ts";
import { HOOK_TARGET, refreshCodexHook } from "./codex-hook.ts";
import { GC_JOB_TARGET, refreshGcJob } from "./gc/refresh-job.ts";
import { type InstallRequest, REFRESH_COMMAND } from "./install-args.ts";
import { install, type InstallPlace } from "./install.ts";
import { installationRevision, toolDrift } from "./installed.ts";
import type { ReleaseManifest } from "./manifest.ts";
import {
  isDefaultHome,
  type MachineResult,
  refreshCommand,
} from "./path-command.ts";
import type { InstallationRecord } from "./record.ts";
import { errorName, type Outcome, refuse } from "./refusal.ts";

/** How long the installed program may take. A lock another install holds is not waited for: it fails that file. */
const REFRESH_TIMEOUT_SEC = 600;

export interface MachineRefresh {
  /** The Jig home the install wrote to. */
  readonly home: string;
  /** The record that is now in force. */
  readonly record: InstallationRecord;
  readonly manifest: ReleaseManifest;
  /** The Bun the `jig` command should run, when the install was asked to write it. */
  readonly bun?: string | undefined;
  /** Whether this install is still the one the record names, checked under the lock. */
  readonly stillCurrent: () => Outcome<boolean>;
}

/** Installs a record under the lock used by machine-file refreshes. */
export async function publishInstallation(
  request: InstallRequest,
  at: InstallPlace,
): Promise<Outcome<InstallationRecord>> {
  try {
    return await exclusiveInstallLock(async () => install(request, at));
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot lock the machine files (${errorName(error)})`,
    );
  }
}

const failure = (target: string, error: unknown): MachineResult => ({
  target,
  outcome: "failed",
  detail: error instanceof Error ? error.message : String(error),
});

/** Runs one refresh under the lock installs and removals take, while this install is still the recorded one; a throw is a failed result. */
async function guarded(
  target: string,
  stillCurrent: MachineRefresh["stillCurrent"],
  refresh: () => MachineResult,
): Promise<MachineResult> {
  try {
    return await exclusiveInstallLock(async () => {
      const current = stillCurrent();
      if (!current.ok)
        return failure(
          target,
          `the installation record is refused (${current.reason})`,
        );
      return current.value
        ? refresh()
        : { target, outcome: "skipped", detail: "a newer install owns it" };
    });
  } catch (error) {
    return failure(target, error);
  }
}

/** The Codex hook, from the verified recorded plugin of the `codex` tool. */
async function hookStep(request: MachineRefresh): Promise<MachineResult> {
  const target = HOOK_TARGET;
  const skipped = (detail: string): MachineResult => ({
    target,
    outcome: "skipped",
    detail,
  });
  const codex = request.record.tools.find((tool) => tool.id === "codex");
  if (!isDefaultHome(request.home))
    return skipped("a trial install under another Jig home leaves it alone");
  if (codex === undefined)
    return skipped("codex is not among the recorded tools");
  return guarded(target, request.stillCurrent, () => {
    const drift = toolDrift(request.manifest, codex);
    return drift === undefined
      ? refreshCodexHook({ pluginHooks: join(codex.pluginRoot, "hooks") })
      : failure(target, drift.reason);
  });
}

/** Refreshes every machine file in this process, which is the installed program; one result for each, in a fixed order. */
export async function refreshMachineFiles(
  request: MachineRefresh,
): Promise<MachineResult[]> {
  const { home, bun, record, stillCurrent } = request;
  return [
    await refreshGcJob(record.harness.path, stillCurrent),
    await refreshClientsJob(home, record.harness.path, stillCurrent),
    await guarded("jig command", stillCurrent, () => refreshCommand(home, bun)),
    await hookStep(request),
  ];
}

const OUTCOMES = ["refreshed", "unchanged", "skipped", "failed"];
const RESULT_TARGETS = [
  GC_JOB_TARGET,
  CLIENTS_JOB_TARGET,
  "jig command",
  HOOK_TARGET,
];

const isResults = (value: unknown): value is MachineResult[] =>
  Array.isArray(value) &&
  value.length === RESULT_TARGETS.length &&
  RESULT_TARGETS.every(
    (target) =>
      value.filter((result) => isRecord(result) && result.target === target)
        .length === 1,
  ) &&
  value.every(
    (result) =>
      isRecord(result) &&
      typeof result.target === "string" &&
      typeof result.outcome === "string" &&
      OUTCOMES.includes(result.outcome) &&
      typeof result.detail === "string",
  );

/** Has the program `record` names refresh the machine files; one failed result when it cannot say what became of them. */
export async function refreshThroughInstalled(
  record: InstallationRecord,
  bun: string | undefined,
): Promise<MachineResult[]> {
  const program = record.harness.path;
  const ran = await run(
    [
      program,
      REFRESH_COMMAND,
      installationRevision(record),
      ...(bun === undefined ? [] : ["--bun", bun]),
    ],
    { timeoutSec: REFRESH_TIMEOUT_SEC, env: personEnv(process.env) },
  );
  const failed = (why: string) => [
    failure("machine files", `${program} could not refresh them: ${why}`),
  ];
  if (ran.timedOut)
    return failed(`it did not finish within ${REFRESH_TIMEOUT_SEC} seconds`);
  if (ran.code !== 0)
    return failed(`exit ${ran.code}: ${ran.stderr.trim().slice(-500)}`);
  try {
    return decodeJson(ran.stdout, isResults, "the refresh results");
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/** One result for people: `target: outcome (detail)`. */
const formatResult = (result: MachineResult): string =>
  `${result.target}: ${result.outcome}${result.detail === "" ? "" : ` (${result.detail})`}`;

/** Prints each result: a failure to standard error, anything else to standard output. */
export function printResults(results: readonly MachineResult[]): void {
  for (const result of results) {
    if (result.outcome === "failed")
      process.stderr.write(`jig: ${formatResult(result)}\n`);
    else console.log(formatResult(result));
  }
}
