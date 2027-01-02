#!/usr/bin/env -S bun --no-env-file
// Scope: the standalone harness's command line. `jig stdio` speaks the
// hosted hub's worker protocol with a dispatcher or a plugin; `jig hub`
// reads and controls managed work through the private viewer origin
// (harness/README.md); `jig run` starts a skill on unmanaged work without a
// hub and `jig skill` runs one script. The installation verbs, collection
// and budget reports are host commands. Help and completion share a frame
// in `jig-command.ts`.
// With no argument it reports which protocol it was built against, and
// `jig protocol-steps` lets the build's checks drive the bindings it holds
// (packages/README.md).
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { cli } from "@jig/protocol/bindings/cli";
import { mcp } from "@jig/protocol/bindings/mcp";
import { runSteps, worker } from "@jig/protocol/bindings/worker";
import { buildLine } from "@jig/protocol/build-identity";
import manifest from "../package.json";
import { altersRuntime, MANAGED_MARK } from "./agent-env.ts";
import { GUARD_COMMAND, guardAttempt } from "./guard.ts";
import { installRequest, REFRESH_COMMAND } from "./install-args.ts";
import type { InstallPlace } from "./install.ts";
import { bunProblem, checkCommandPath } from "./path-command.ts";
import {
  driftedTools,
  managedProblem,
  type Place,
  readInstalled,
  runningHere,
  installationRevision,
  stillRecordedRevision,
} from "./installed.ts";
import { PROTOCOL } from "./manifest.ts";
import { jigHome, recordPath } from "./record.ts";
import {
  errorName,
  EXIT,
  exitCodeOf,
  guidance,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { FIRST_INSTALL_COMMAND } from "./first-install/command.ts";
import type { HostCommand } from "./host-commands.ts";
import { ISOLATED_COMMAND, runIsolated } from "./isolated-agent.ts";
import {
  MERGE_ISOLATION_INSIDE,
  mergeReachable,
} from "./merge-isolation-inside.ts";
import { ORDER_KINDS, repairProblem, verdictProblem } from "./orders.ts";
import { cwdGitCommonDir, isCommitSha } from "./patch-check.ts";
import { handInPatchProblem, readHandIn } from "./proposal.ts";
import type { OrderName } from "./protocol.ts";
import { stdio } from "./session.ts";
import { CHECK_COMMAND, FINISH_COMMAND } from "./switch/command-names.ts";
import {
  checkReleaseCommand,
  finishUpgradeCommand,
  repairFirst,
} from "./switch/commands.ts";
import { outliveReaders } from "./stdout.ts";
import type { Caller } from "./trusted-file.ts";

const USAGE = "usage: jig verify [--managed]";

/** A variable this process was given that changes the program that runs. */
const alteringName = (): string | undefined =>
  Object.keys(process.env).find(
    (name) => altersRuntime(name) && process.env[name] !== "",
  );

const print = (line: string): void => console.log(line);

function refused(refusal: Refusal): number {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

function place(): Place {
  return {
    recordPath: recordPath(jigHome(process.env.JIG_HOME)),
    caller: { cwd: process.cwd(), uid: process.getuid?.() },
    running: runningHere(),
  };
}

/** Loaded only by the commands that refresh: it brings process-wide signal handling, which would end a `run` or `stdio` that answers a stop itself. */
const machineFiles = () => import("./machine-files.ts");

function installPlace(): InstallPlace {
  const { caller, running } = place();
  return { home: jigHome(process.env.JIG_HOME), caller, running };
}

/** The caller of a command that jig, its launcher or the dispatcher starts by its path. */
const internal = (caller: Caller): Caller => ({ ...caller, isInternal: true });

async function installCommand(args: readonly string[]): Promise<number> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker installs nothing"),
    );
  const request = installRequest(args);
  if (!request.ok) return refused(request);
  const at = installPlace();
  if (request.value.bun !== undefined) {
    const problem = bunProblem(request.value.bun);
    if (problem !== undefined)
      return refused(refuse("invalid-request", problem));
    const free = checkCommandPath(at.home);
    if (!free.ok) return refused(free);
  }
  const { install } = await import("./install.ts");
  const installed = await install(request.value, at);
  if (!installed.ok) return refused(installed);
  const { record, jobs } = installed.value;
  print(
    `jig: installed harness ${record.harness.version}, release ${record.sequence}`,
  );
  print(record.harness.path);
  const { printResults } = await machineFiles();
  printResults(jobs);
  return EXIT.done;
}

/** Refreshes the machine files from this program, the installed one, and prints the results as JSON. */
async function refreshCommand(args: readonly string[]): Promise<number> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker refreshes nothing"),
    );
  const [revision, option, bun, ...rest] = args;
  if (
    revision === undefined ||
    rest.length > 0 ||
    (option !== undefined && (option !== "--bun" || bun === undefined))
  )
    return refused(
      refuse(
        "invalid-request",
        `usage: jig ${REFRESH_COMMAND} <revision> [--bun <path>]`,
      ),
    );
  const here = place();
  const at = { ...here, caller: internal(here.caller) };
  const installed = readInstalled(at);
  if (!installed.ok) return refused(installed);
  const [drift] = driftedTools(installed.value);
  if (drift !== undefined) return refused(drift);
  const { record } = installed.value;
  if (installationRevision(record) !== revision)
    return refused(
      refuse("stale-revision", "the installation changed before the refresh"),
    );
  const { refreshMachineFiles } = await machineFiles();
  const results = await refreshMachineFiles({
    home: installPlace().home,
    record,
    bun,
    stillCurrent: () => stillRecordedRevision(at, revision),
  });
  print(JSON.stringify(results));
  return EXIT.done;
}

/** Checks the installed set again; plugin drift is a note unless managed work is asked about. */
function verifyCommand(args: readonly string[]): number {
  const [mode, ...rest] = args;
  if (rest.length > 0 || (mode !== undefined && mode !== "--managed"))
    return refused(refuse("invalid-request", USAGE));
  const installed = readInstalled(place());
  if (!installed.ok) return refused(installed);
  const problem =
    mode === "--managed" ? managedProblem(installed.value) : undefined;
  if (problem !== undefined) return refused(problem);
  for (const drift of driftedTools(installed.value))
    process.stderr.write(`jig: ${drift.reason}; managed work is refused\n`);
  const { harness, sequence } = installed.value.record;
  print(`jig: harness ${harness.version}, release ${sequence}: verified`);
  return EXIT.done;
}

async function limitsCommand(args: readonly string[]): Promise<number> {
  const [tool, ...rest] = args;
  if (tool === undefined || rest.length > 0)
    return refused(refuse("invalid-request", "usage: jig limits <tool>"));
  const installed = readInstalled(place());
  if (!installed.ok) return refused(installed);
  const { limitsLine } = await import("./limits-command.ts");
  print(await limitsLine(tool, installed.value, process.env));
  return EXIT.done;
}

/** The bindings the harness holds, for the checks that drive an installed program through a file of steps. */
function stepsCommand(args: readonly string[]): number {
  const [file] = args;
  if (file === undefined)
    return refused(refuse("invalid-request", "protocol-steps needs a file"));
  const steps = JSON.parse(readFileSync(file, "utf8"));
  const results = runSteps({ cli, mcp, worker }, steps);
  print(JSON.stringify({ package: manifest.name, results }));
  return EXIT.done;
}

async function mergeProbeInside(args: readonly string[]) {
  return (await mergeReachable(args)) ? EXIT.refused : EXIT.done;
}

async function mergeProbe(args: readonly string[]) {
  const [origin, ...paths] = args;
  if (!origin || process.env[MANAGED_MARK] !== undefined) return EXIT.malformed;
  const address = URL.parse(origin);
  if (address?.protocol !== "https:" || address.origin !== origin)
    return EXIT.malformed;
  const { mergeIsolationProbe } = await import("./isolation.ts");
  if (!(await mergeIsolationProbe(origin, paths))) return EXIT.refused;
  print("merge isolation verified");
  return EXIT.done;
}

function identity(): number {
  print(
    JSON.stringify({
      package: manifest.name,
      protocol: PROTOCOL_VERSION,
      messages: MESSAGE_KINDS.length,
    }),
  );
  return EXIT.done;
}

/** Which build this is, as `jig version` says it: its version, its commit and the protocol it speaks. */
const versionLine = (): string => buildLine("jig", PROTOCOL);

function versionCommand(name: string, args: readonly string[]): number {
  if (args.length > 0)
    return refused(refuse("invalid-request", `usage: jig ${name}`));
  print(versionLine());
  return EXIT.done;
}

/** The commands that read their own arguments, whose `--help` the command frame prints. */
const FRAMED_HELP: readonly string[] = [
  "install",
  "verify",
  "version",
  "run",
  "skill",
  "stdio",
];

/** Whether `args` ask only for the help of a command the frame lists. */
const asksForHelp = (args: readonly string[]): boolean =>
  args.length === 2 &&
  args[1] === "--help" &&
  FRAMED_HELP.includes(args[0] ?? "");

/** Runs a host-local command: it needs no hub, plugin or network, so the installed set is not checked on start. */
async function runHostCommand(
  name: HostCommand,
  args: readonly string[],
): Promise<number> {
  const { runHostCommand: run } = await import("./host-commands.ts");
  return run(name, args, place);
}

function checkHandInExtra(
  orderKind: OrderName,
  directory: string,
  made: import("./artifacts.ts").Collected,
  commitOrMerge: string | undefined,
  owedArms: readonly string[],
): string | undefined {
  if (commitOrMerge === undefined) return undefined;
  if (orderKind === "followup.execute")
    return verdictProblem(commitOrMerge, owedArms, made);
  if (!made.refs.some((ref) => ref.kind === "patch")) return undefined;
  const commonDir = cwdGitCommonDir(process.cwd());
  return commonDir
    ? handInPatchProblem(
        orderKind,
        directory,
        made,
        commitOrMerge,
        commonDir,
        "/usr/bin/git",
      )
    : `not inside a git checkout to check the patch against ${commitOrMerge}`;
}

function validHandInExtra(
  kind: OrderName,
  commitOrMerge: string | undefined,
  owedArms: readonly string[],
): boolean {
  if (commitOrMerge === undefined) return true;
  if (kind === "followup.execute") return true;
  return (
    "patch" in ORDER_KINDS[kind].artifacts &&
    owedArms.length === 0 &&
    isCommitSha(commitOrMerge)
  );
}

/** Ends the arguments of `check-handin` when the order lets its agent ask. */
const MAY_ASK = "--may-ask";

const COMMANDS: Readonly<
  Record<string, (args: readonly string[]) => number | Promise<number>>
> = {
  stdio: () => stdio(place()),
  "check-handin": (args) => {
    const asks = args.at(-1) === MAY_ASK;
    const [kind, directory, commitOrMerge, ...owedArms] = asks
      ? args.slice(0, -1)
      : args;
    if (
      !kind ||
      !directory ||
      !Object.hasOwn(ORDER_KINDS, kind) ||
      !validHandInExtra(kind as OrderName, commitOrMerge, owedArms)
    )
      return refused(
        refuse(
          "invalid-request",
          "usage: jig check-handin <order-kind> <output-directory> [<commit> | <merge-sha> <owed-arm>...] [--may-ask]",
        ),
      );
    const orderKind = kind as OrderName;
    const checked = readHandIn(orderKind, directory, [], asks);
    if (!checked.ok) return refused(checked);
    if ("question" in checked.value) {
      print("The question's format is valid.");
      return EXIT.done;
    }
    const { proposal, made } = checked.value;
    const problem =
      (orderKind === "ci.repair" ? repairProblem(proposal, made) : undefined) ??
      checkHandInExtra(orderKind, directory, made, commitOrMerge, owedArms);
    if (problem !== undefined)
      return refused(refuse("proposal-mismatch", problem));
    print("Hand-in format is valid.");
    return EXIT.done;
  },
  // Internal: the first program inside a managed agent's isolation.
  [ISOLATED_COMMAND]: runIsolated,
  // For the dispatcher: whether a tool's account can take work now.
  limits: limitsCommand,
  // What Jig and this installation know about each language model.
  models: async (args) => {
    const { runModels } = await import("./models/command.ts");
    return runModels(args, jigHome(process.env.JIG_HOME));
  },
  "model-check": async (args) => {
    const { modelUpkeepCommand } = await import("./models/upkeep/command.ts");
    return modelUpkeepCommand(args, jigHome(process.env.JIG_HOME));
  },
  // Host-managed agent client updates, verification, rollback, pruning and timer units.
  clients: async (args) => {
    const { runClientsCommand } = await import("./clients/command.ts");
    return runClientsCommand(args, place());
  },
  hub: async (args) => {
    const { runHub } = await import("./hub/main.ts");
    return runHub(args);
  },
  // An agent's own topic in the Hub, with its questions and the person's tasks.
  topic: async (args) => {
    const { runTopic } = await import("./topic/main.ts");
    return runTopic("topic", args);
  },
  decision: async (args) => {
    const { runTopic } = await import("./topic/main.ts");
    return runTopic("decision", args);
  },
  task: async (args) => {
    const { runTopic } = await import("./topic/main.ts");
    return runTopic("task", args);
  },
  run: async (args) => {
    const { runLocal } = await import("./local/run.ts");
    return runLocal(args, place());
  },
  // A script of a skill, for the skill texts and for the scripts themselves.
  skill: async (args) => {
    const { runSkill } = await import("./skills/command.ts");
    return runSkill(args, place);
  },
  // Internal: drive-pr's state reaper, which `jig gc` runs as a child of the harness itself.
  "reap-state": (args) => runHostCommand("reap-state", args),
  // Internal: stands by one attempt, and ends what is left of it when its harness is killed.
  [GUARD_COMMAND]: guardAttempt,
  // Internal: what `jig doctor` starts to ask which private places open.
  "probe-places": async () => {
    const { printPlaces } = await import("./place-probe.ts");
    return printPlaces();
  },
  gc: (args) => runHostCommand("gc", args),
  budget: (args) => runHostCommand("budget", args),
  // Internal: what an install or an upgrade has the program it installed do.
  [REFRESH_COMMAND]: refreshCommand,
  // Internal: what a change of sets has the new set do, and a cut-off one the kept set.
  [CHECK_COMMAND]: (args) => {
    const at = place();
    return checkReleaseCommand(args, { ...at, caller: internal(at.caller) });
  },
  [FINISH_COMMAND]: (args) => {
    const at = installPlace();
    return finishUpgradeCommand(args, { ...at, caller: internal(at.caller) });
  },
  install: installCommand,
  // Internal: what the install script starts once it has checked the release.
  [FIRST_INSTALL_COMMAND]: async (args) => {
    if (process.env[MANAGED_MARK] !== undefined)
      return refused(
        refuse("effect-forbidden", "a managed worker installs nothing"),
      );
    const { firstInstall } = await import("./first-install/set-up.ts");
    return firstInstall(args, installPlace());
  },
  verify: verifyCommand,
  version: (args) => versionCommand("version", args),
  // The form most programs answer. Only alone: behind a mistyped command it stays a refusal.
  "--version": (args) => versionCommand("--version", args),
  "protocol-steps": stepsCommand,
  "merge-isolation-probe": mergeProbe,
  [MERGE_ISOLATION_INSIDE]: mergeProbeInside,
};

/** The commands that a change of sets starts itself, those that run inside an agent's isolation or beside it, and the one that removes an installation nothing can repair. */
const DURING_A_CHANGE: readonly string[] = [
  CHECK_COMMAND,
  FINISH_COMMAND,
  REFRESH_COMMAND,
  ISOLATED_COMMAND,
  GUARD_COMMAND,
  MERGE_ISOLATION_INSIDE,
  "check-handin",
  "probe-places",
  "protocol-steps",
  "version",
  "uninstall",
];

/** These settle it once more themselves and answer in their own form, and an install or an upgrade can end a change that nothing else can. */
const CHANGES: readonly string[] = ["install", "upgrade", "rollback"];

/** Settles a change that was cut off, unless the command does without or an agent asks. */
async function repairedFor(name: string): Promise<Outcome<void>> {
  if (DURING_A_CHANGE.includes(name) || process.env[MANAGED_MARK] !== undefined)
    return ok(undefined);
  const repaired = await repairFirst(installPlace());
  return CHANGES.includes(name) ? ok(undefined) : repaired;
}

/** `stdio` takes nothing but a question for its help. */
const isMisusedStdio = (args: readonly string[]): boolean =>
  args[0] === "stdio" && args.length > 1 && !asksForHelp(args);

/** The commands a person gives that say first when this machine has not heard of withdrawn releases for long. `jig upgrade` and `jig doctor` ask for them. */
const WARNED_FIRST: readonly string[] = ["run", "verify", "rollback", "status"];

async function main(args: readonly string[]): Promise<number> {
  outliveReaders();
  const altering = alteringName();
  if (altering !== undefined)
    return refused(
      refuse(
        "invalid-request",
        `${altering} is set, which changes the program that runs; start the harness without it`,
      ),
    );
  const [name, ...rest] = args;
  if (name === undefined) return identity();
  if (isMisusedStdio(args))
    return refused(refuse("invalid-request", "usage: jig stdio"));
  const repaired = await repairedFor(name);
  if (!repaired.ok) return refused(repaired);
  if (
    WARNED_FIRST.includes(name) &&
    process.env[MANAGED_MARK] === undefined &&
    !args.includes("--help")
  ) {
    const { warnOfSilence } = await import("./trust/silence.ts");
    warnOfSilence(installPlace());
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (command !== undefined && !asksForHelp(args)) return command(rest);
  // Help, completion, an unknown command and the verbs that manage the installation.
  const { runJig } = await import("./jig-command.ts");
  return runJig(args, { at: place(), install: installPlace() });
}

/** Where an unexpected error came from; its message may quote what it read, so it is left out. */
function defect(error: unknown): number {
  const frames =
    error instanceof Error
      ? (error.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l))
      : [];
  process.stderr.write(
    `jig: internal-defect: ${errorName(error)}\n${frames.join("\n")}\n`,
  );
  return EXIT.defect;
}

// Nothing holds the process here: the agent's pipes and the input are closed
// by whoever opened them, and output still pending is written first.
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.exitCode = defect(error);
  },
);
