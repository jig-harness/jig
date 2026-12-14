/**
 * `jig dispatch`: one tick of the dispatcher. It reads the tracker, the
 * forge's drive ledgers, the session runtime and this machine's launch
 * records for each repository and prints every stage it would start, with
 * the record that wants it and the evidence. With `--apply` it starts the
 * stages the machine file (`~/.jig/dispatch.yaml`) enables for each
 * repository: the drives' re-arms and takeovers, and the follow-ups and
 * the pickups as headless passes.
 * `jig dispatch install` writes the timer that runs `--apply` every
 * interval; `jig dispatch result` is how a dispatched session or follow-up pass
 * records how it ended, and `jig dispatch report` its closing report;
 * `jig dispatch marker` is how a follow-up command
 * claims a merged pull request's follow-up, checks its claim and marks it
 * done or failed; `jig dispatch labels` creates the pull request state labels
 * a repository turns on, once, with no job installed; `jig dispatch dashboard` serves one page over the outcome log while
 * it runs; `jig dispatch log` prints the outcome log as text; `jig dispatch
 * line --json` prints the newest tick's line as the dashboard serves it;
 * `jig dispatch clear` removes a launch record only a person can settle;
 * `jig dispatch attach` follows a process run's output or takes the run over;
 * `jig dispatch probe` reads the forge for what changed since the last probe
 * and, with `--apply`, wakes those repositories' ticks; `jig dispatch local`
 * reads this host alone and, with `--apply`, writes the local view and wakes
 * the ticks it saw something for; `jig dispatch check`
 * checks the configuration a tick reads from a repository, for its CI.
 */
import { formatJson } from "../shared/json-out.ts";
import { basename, dirname } from "node:path";
import { consumerRoot } from "../shared/consumer.ts";
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import {
  type DispatchArguments,
  dispatchCommand,
  strictDispatchCommand,
} from "./command.ts";
import { dashboardAction } from "./dashboard-command.ts";
import { attachMain } from "./attach.ts";
import { checkMain } from "./check-command.ts";
import { clearMain } from "./clear.ts";
import { installDispatch } from "./install.ts";
import { installLabels } from "./install-labels.ts";
import { enterReader, newerStateRefusal } from "./lib/state.ts";
import { lineMain } from "./line-command.ts";
import { logMain } from "./log-command.ts";
import {
  type MachineConfig,
  machineConfigPath,
  readMachineConfig,
} from "./lib/machine-config.ts";
import { elapsed, formatReceipt } from "./lib/report.ts";
import { markerMain } from "./marker.ts";
import { probeMain } from "./probe-command.ts";
import { localMain } from "./local-command.ts";
import { reportMain } from "./cli-reports.ts";
import { readReceipt, receiptPaths, type TickReceipt } from "./receipts.ts";
import { upgradeLine } from "../runtime/upgrade-record.ts";
import {
  framedResultMain,
  guardedResult,
  refusedResultMain,
  resultMain,
} from "./result.ts";
import { reportFileMain } from "./report-command.ts";
import { releaseOwedMain } from "./release-owed-command.ts";
import { runTick, SWEEP_OBSERVE_WAIT_MS } from "./tick.ts";

export { type DispatchArguments, dispatchCommand, strictDispatchCommand };

/** Exit when another tick holds the lock. */
const LOCK_HELD_EXIT = 3;

/**
 * How long a tick waits for a repository another tick holds: the timer's
 * sweep (`--apply` over the machine file's repositories) waits, so a woken
 * tick holding one does not drop it from the sweep; a tick a caller names
 * repositories for (a wake-up) or a report does not. `JIG_DISPATCH_OBSERVE_WAIT_MS`
 * names another wait for a test.
 */
function observeLockWaitMs(args: {
  apply: boolean;
  repos: readonly string[];
}): number {
  if (!args.apply || args.repos.length > 0) return 0;
  const named = Number(process.env.JIG_DISPATCH_OBSERVE_WAIT_MS);
  return process.env.JIG_DISPATCH_OBSERVE_WAIT_MS &&
    Number.isSafeInteger(named) &&
    named >= 0
    ? named
    : SWEEP_OBSERVE_WAIT_MS;
}

type Tick = Extract<DispatchArguments, { action: "tick" }>;

/** How long a tick took, where its receipt timed its phases. */
function took(r: TickReceipt): string {
  const phases = Object.values(r.phasesMs ?? {});
  if (phases.length === 0) return "";
  return ` in ${elapsed(phases.reduce((n, ms) => n + (ms ?? 0), 0))}`;
}

/** How many defects a receipt records, its own and its repositories'. */
function defects(r: TickReceipt): string {
  const n =
    r.repos.filter((repo) => repo.defect !== undefined).length +
    r.repos.reduce((sum, repo) => sum + (repo.stageDefects?.length ?? 0), 0) +
    (r.defect === undefined ? 0 : 1);
  return n === 0 ? "" : `, ${n} defect(s)`;
}

/** The upgrade the launcher ran before the tick, where it ran one. */
function upgraded(r: TickReceipt): string {
  return r.upgrade === undefined ? "" : `  upgrade ${upgradeLine(r.upgrade)}`;
}

/** One line per receipt that reads: its run, outcome, duration, size, defects, upgrade and file. */
function listReceipts(paths: readonly string[]): void {
  for (const path of paths) {
    const r = readReceipt(path);
    if (r === null) continue;
    const actions = r.repos.reduce((n, repo) => n + repo.actions.length, 0);
    console.log(
      `${r.runId}  ${r.startedAt}  ${r.lockHeldBy !== undefined ? "lock held" : r.completed ? `exit ${r.exitStatus}` : "incomplete"}${took(r)}  ${r.repos.length} repositor${r.repos.length === 1 ? "y" : "ies"}, ${actions} action(s)${defects(r)}${upgraded(r)}  ${path}`,
    );
  }
}

/** Lists every receipt, or that day's (`YYYY-MM-DD`), or prints the run with that id. */
export function showReceipts(id: string | undefined): number {
  const paths = receiptPaths();
  if (id === undefined) {
    listReceipts(paths);
    return 0;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(id)) {
    listReceipts(paths.filter((path) => basename(dirname(path)) === id));
    return 0;
  }
  const path = paths.find(
    (p) => p.endsWith(`/${id}.json`) || p.endsWith(`\\${id}.json`),
  );
  const receipt = path === undefined ? null : readReceipt(path);
  if (receipt === null) throw new ExitError(USAGE_EXIT, `No receipt ${id}`);
  console.log(formatJson(receipt));
  return 0;
}

/** The machine file, or null without one; one that does not read is a usage error (exit 2). */
export function machineFile(): MachineConfig | null {
  const machine = readMachineConfig();
  if (!machine.ok) throw new ExitError(USAGE_EXIT, machine.failure.reason);
  return machine.value;
}

/** The repositories a tick reads: `--repo`, else the machine file's, else this checkout. */
function repositories(options: Tick, machine: MachineConfig | null): string[] {
  if (options.repos.length > 0) return [...options.repos];
  if (machine !== null && machine.repositories.length > 0)
    return machine.repositories.map((r) => r.path);
  return [consumerRoot()];
}

type Subcommand = Exclude<DispatchArguments, { action: "tick" }>;

/** Forward a refused pickup's result: `--refused`, `--key` and `--reason`, and no handoff. */
function refusedResult(
  args: Extract<Subcommand, { action: "result" }>,
): number {
  if (
    args.pr !== undefined ||
    args.none !== undefined ||
    args.until !== undefined
  ) {
    console.error(
      "jig dispatch result: --refused is a failed pickup's; it takes no --pr, --none or --until",
    );
    return 2;
  }
  return refusedResultMain(args.record, args.token, args.outcome, {
    refused: args.refused,
    keys: args.keys,
    reasons: args.reasons,
  });
}

/** `failed --decision <file|->`: the decision's text read, then recorded with the result. */
async function decisionResult(
  args: Extract<Subcommand, { action: "result" }> & { decision: string },
): Promise<number> {
  if (
    [args.pr, args.none, args.until].some((v) => v !== undefined) ||
    args.refused.length > 0 ||
    args.keys.length > 0 ||
    args.reasons.length > 0
  ) {
    console.error(
      "jig dispatch result: --decision is a failed pass's; it takes no --pr, --none, --until or --refused",
    );
    return 2;
  }
  let text: string;
  try {
    text =
      args.decision === "-"
        ? await Bun.stdin.text()
        : await Bun.file(args.decision).text();
  } catch (error) {
    console.error(
      `jig dispatch result: the decision could not be read from ${args.decision === "-" ? "standard input" : args.decision}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }
  return framedResultMain(args.record, args.token, args.outcome, text);
}

/** Whether a `waits` result names anything it does not take: a handoff, a refusal, a decision or a second reason. */
function waitsOverreach(
  args: Extract<Subcommand, { action: "result" }>,
): boolean {
  return (
    [args.pr, args.none, args.decision].some((v) => v !== undefined) ||
    args.refused.length > 0 ||
    args.keys.length > 0 ||
    args.reasons.length > 1
  );
}

/** The `waits` options given, as the command line `resultMain` reads. */
function waitsArgv(args: Extract<Subcommand, { action: "result" }>): string[] {
  const named: Array<[string, string | undefined]> = [
    ["--until", args.until],
    ["--reason", args.reasons[0]],
    ["--arm", args.arm],
    ["--until-merged", args.untilMerged],
    ["--until-closed", args.untilClosed],
  ];
  return named.flatMap(([flag, value]) =>
    value === undefined ? [] : [flag, value],
  );
}

/** `waits --until <time> [--reason rate-limit|pending|test-lock] [--arm <name>]`: no handoff, refusal or decision beside it. */
function waitsResult(args: Extract<Subcommand, { action: "result" }>): number {
  if (waitsOverreach(args)) {
    console.error(
      "jig dispatch result: waits takes --until (optional with --reason test-lock), and at most one --reason and one --arm; no --pr, --none, --decision, --refused or --key",
    );
    return 2;
  }
  return resultMain([
    args.record,
    args.token,
    args.outcome,
    ...waitsArgv(args),
  ]);
}

/** A `waits` result forwarded, or `--arm` refused beside any other; `null` for any other result. */
function waitsRoute(
  args: Extract<Subcommand, { action: "result" }>,
): number | null {
  if (args.outcome === "waits") return waitsResult(args);
  if (
    [args.arm, args.untilMerged, args.untilClosed].every(
      (value) => value === undefined,
    )
  )
    return null;
  console.error(
    "jig dispatch result: --arm, --until-merged and --until-closed go only with waits",
  );
  return 2;
}

/** Forward a session result and its mutually exclusive handoff arguments. */
function sessionResultMain(
  args: Extract<Subcommand, { action: "result" }>,
): number | Promise<number> {
  const waited = waitsRoute(args);
  if (waited !== null) return waited;
  if (args.decision !== undefined)
    return decisionResult({ ...args, decision: args.decision });
  if (
    [args.pr, args.none, args.until].filter((v) => v !== undefined).length > 1
  ) {
    console.error(
      "jig dispatch result: pass one of --pr, --none and --until, not several",
    );
    return 2;
  }
  if (
    args.refused.length > 0 ||
    args.keys.length > 0 ||
    args.reasons.length > 0
  )
    return refusedResult(args);
  return resultMain([
    args.record,
    args.token,
    args.outcome,
    ...(args.pr === undefined ? [] : ["--pr", String(args.pr)]),
    ...(args.none === undefined ? [] : ["--none", args.none]),
    ...(args.until === undefined ? [] : ["--until", args.until]),
  ]);
}

type RepositoryAction = Extract<
  Subcommand,
  { action: "labels" | "marker" | "check" }
>;

const REPOSITORY_ACTIONS: ReadonlySet<string> = new Set([
  "labels",
  "marker",
  "check",
]);

function isRepositoryAction(args: Subcommand): args is RepositoryAction {
  return REPOSITORY_ACTIONS.has(args.action);
}

/** The subcommands that act on one repository: the label setup, the follow-up marker and the configuration check. */
function repositoryAction(args: RepositoryAction): number | Promise<number> {
  if (args.action === "check") return checkMain(args.repo ?? consumerRoot());
  if (args.action === "labels")
    return installLabels(
      args.repos.length === 0 ? [consumerRoot()] : args.repos,
      args.confirm,
    );
  return markerMain({
    verb: args.verb,
    pr: args.pr,
    comment: args.comment ?? null,
    repo: args.repo ?? null,
  });
}

type RunAction = Extract<Subcommand, { action: "line" | "clear" | "attach" }>;

const RUN_ACTIONS: ReadonlySet<string> = new Set(["line", "clear", "attach"]);

function isRunAction(args: Subcommand): args is RunAction {
  return RUN_ACTIONS.has(args.action);
}

/** The subcommands that read or settle one process run, or none. */
function runAction(args: RunAction): number | Promise<number> {
  if (args.action === "line") return lineMain();
  if (args.action === "clear") return clearMain(args.record);
  if (!args.takeOver) enterReader();
  return attachMain(args.record, { takeOver: args.takeOver });
}

type LoopAction = Extract<Subcommand, { action: "probe" | "local" }>;

const LOOP_ACTIONS: ReadonlySet<string> = new Set(["probe", "local"]);

function isLoopAction(args: Subcommand): args is LoopAction {
  return LOOP_ACTIONS.has(args.action);
}

function loopMain(args: LoopAction): number | Promise<number> {
  const options = { apply: args.apply, json: args.json };
  return args.action === "probe"
    ? probeMain(
        {
          ...options,
          jira: args.jira,
          ...(args.service === undefined ? {} : { service: args.service }),
        },
        machineFile(),
      )
    : localMain(options, machineFile());
}

/** A subcommand's run: everything but the tick. */
function subcommandMain(
  args: Subcommand,
  script: string,
): number | Promise<number> {
  if (args.action === "result")
    return guardedResult(args.record, args.token, () =>
      sessionResultMain(args),
    );
  if (args.action === "report")
    return reportFileMain(args.record, args.token, args.file);
  if (args.action === "release-owed")
    return releaseOwedMain(
      args.record,
      args.token,
      args.tag,
      args.item,
      args.state,
    );
  if (args.action === "receipts") return showReceipts(args.runId);
  if (args.action === "log") {
    enterReader();
    return logMain({
      jsonl: args.jsonl,
      acceptance: args.acceptance,
      ...(args.since === undefined ? {} : { since: args.since }),
    });
  }
  if (isRunAction(args)) return runAction(args);
  if (isLoopAction(args)) return loopMain(args);
  if (args.action === "sweeps" || args.action === "capacity")
    return reportMain(args);
  if (args.action === "dashboard")
    return dashboardAction(args, script, machineFile);
  if (isRepositoryAction(args)) return repositoryAction(args);
  return installAction(args, script);
}

/** `install`. A removal needs no machine file: a broken one must not keep the timer installed. */
function installAction(
  args: Extract<Subcommand, { action: "install" }>,
  script: string,
): Promise<number> {
  return installDispatch(
    {
      intervalMs: args.intervalMs ?? null,
      localIntervalMs: args.localIntervalMs ?? null,
      confirm: args.confirm,
      uninstall: args.uninstall,
      env: args.env,
    },
    script,
    args.uninstall ? null : machineFile(),
  );
}

export async function dispatchMain(
  args: DispatchArguments,
  script = "",
): Promise<number> {
  try {
    return await commandMain(args, script);
  } catch (error) {
    // A state database a newer plugin wrote is refused by every command that reads it.
    const newer = newerStateRefusal(error);
    if (newer !== null)
      throw new ExitError(USAGE_EXIT, `jig dispatch: ${newer}`, {
        cause: error,
      });
    throw error;
  }
}

async function commandMain(
  args: DispatchArguments,
  script: string,
): Promise<number> {
  if (args.action !== "tick") return subcommandMain(args, script);
  const machine = machineFile();
  if (args.apply && machine === null)
    throw new ExitError(
      USAGE_EXIT,
      `jig dispatch --apply needs the machine file ${machineConfigPath()}: the repositories, the stages enabled for each and the accounts it may bill (see CONFIGURATION.md § The machine's dispatch file). Run without --apply for the report.`,
    );
  const result = await runTick({
    repos: repositories(args, machine),
    apply: args.apply,
    observeLockWaitMs: observeLockWaitMs(args),
    machine,
    ...(args.followupSince === undefined
      ? {}
      : { followupSince: args.followupSince }),
  });
  if ("held" in result) {
    console.error(`jig dispatch: another tick holds the lock: ${result.held}`);
    return LOCK_HELD_EXIT;
  }
  console.log(
    args.json
      ? formatJson(result.receipt)
      : formatReceipt(result.receipt, result.path),
  );
  return result.receipt.exitStatus;
}
