// Scope: the commands of the host's loop. `run` is what the unit starts, and
// its events go to standard output as one JSON line each.
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { measureProgram } from "@jig/protocol/package-digest";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import type { HostClock } from "@jig/protocol/hub-client";
import { hostLifecycle } from "../enrollment/lifecycle.ts";
import { openEnrollmentState } from "../enrollment/state.ts";
import { SettingsProblem } from "../publisher/settings.ts";
import { writePrivate } from "../private-file.ts";
import { accountWaits } from "./account-waits.ts";
import type { HostPorts } from "./attempt.ts";
import { type HostConfig, readHostConfig } from "./config.ts";
import { readFailures } from "./failures.ts";
import { hostHub } from "./hub.ts";
import { keepReport, measureInstalled } from "./installed.ts";
import { runHost } from "./loop.ts";
import { endPauses } from "./pause.ts";
import {
  holdAlone,
  isInUnit,
  limitAgents,
  openGroup,
  StillRunning,
} from "./process.ts";
import { pacePreparations } from "./write-pace.ts";
import { hostEffects, type ResumePublication } from "./publication.ts";
import { accountWaitKey, quotaWindows, reportLimit } from "./quotas.ts";
import {
  admitted,
  handOver,
  reportUnusedPins,
  stableEntry,
} from "./release-in-force.ts";
import { SIGN_IN_VARS, signInFile } from "./runners.ts";
import { accountUses, followSignIns } from "./sign-in-moves.ts";
import { openSlots } from "./slot.ts";
import { checkUnit, hostUnit, REPLACED } from "./unit.ts";

const COMMANDS = [
  "run",
  "pause",
  "resume",
  "unit",
  "failures",
  "report-limit",
  "clear-limit",
] as const;
type Command = (typeof COMMANDS)[number];

export const isHostCommand = (
  command: string | undefined,
): command is Command => COMMANDS.some((name) => name === command);

const clock: HostClock = {
  now: () => Temporal.Now.instant().epochMilliseconds,
  sleep,
};

const log: HostPorts["log"] = (event, details) =>
  console.log(JSON.stringify({ event, ...details }));

/** What carries out the effects of an attempt, as the process `hub` speaks for. */
type Effects = (
  hub: ReturnType<typeof hostHub>,
  clock: HostClock,
  hostId: string,
) => Pick<
  HostPorts,
  | "ledger"
  | "finish"
  | "refuses"
  | "discardUnfinishedAnswer"
  | "over"
  | "linear"
  | "ownIssues"
  | "mergeTick"
  | "mergePrivatePaths"
  | "publicationApproved"
> & { readonly resume?: ResumePublication };

/** Take every agent sign-in out of this process's environment, which git, gh
 * and other runners' harnesses inherit. */
function takeSignIn(): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of SIGN_IN_VARS) {
    const value = process.env[name];
    delete process.env[name];
    if (value) found[name] = value;
  }
  return found;
}

function hostSlots(config: HostConfig) {
  return openSlots(
    join(config.state, `${config.instance}.attempts`),
    join(config.state, `${config.instance}.attempt.json`),
  );
}

/** Run the loop until the unit stops it. */
export async function follow(
  config: HostConfig,
  effects: Effects,
  file?: string,
): Promise<void> {
  checkUnit(log);
  reportUnusedPins(config, log);
  const signIn = takeSignIn();
  const state = openEnrollmentState(config.state, config.instance);
  const digest = measureProgram(import.meta.dir);
  using _alone = await admitted(config, digest, clock);
  const installed = config.installation
    ? measureInstalled(config.installation, digest)
    : undefined;
  // Found out now and not by the first attempt, which it would spend.
  limitAgents(config.agentLimits, log);
  pacePreparations(config.preparationMiBPerSecond, log);
  await openGroup("check")?.clear(clock);
  const lifecycle = hostLifecycle(state, digest, clock, installed);
  const hub = hostHub(state, clock, {
    greet: (incarnation) => lifecycle.greet(incarnation).then(() => undefined),
    connectivity: (reachable) =>
      log(reachable ? "hub-reconnected" : "hub-disconnected"),
  });
  const shutdown = new AbortController();
  const events = new EventTarget();
  const stop = () => shutdown.abort();
  const requestReload = () => events.dispatchEvent(new Event("reload"));
  const stops = ["SIGTERM", "SIGINT"] as const;
  const reloads = file ? (["SIGHUP"] as const) : [];
  for (const signal of stops) process.once(signal, stop);
  for (const signal of reloads) process.on(signal, requestReload);
  using _signals = {
    [Symbol.dispose]() {
      for (const signal of stops) process.off(signal, stop);
      for (const signal of reloads) process.off(signal, requestReload);
    },
  };
  const hostEffects = effects(hub, clock, state.current().hostId);
  const isOver = await runHost(
    {
      ...hostEffects,
      signIn,
      config,
      ...(file ? { reload: { events, read: () => readHostConfig(file) } } : {}),
      hub,
      slots: hostSlots(config),
      async takeOver() {
        const { incarnation, rollout } = await lifecycle.restart();
        hub.speakAs(incarnation);
        if (!installed) return;
        keepReport(config, { incarnation, installed });
        log("packages-reported", { installed, rollout: rollout ?? null });
      },
      clock,
      log,
    },
    shutdown.signal,
  );
  if (!isOver) process.exitCode = REPLACED;
}

function resetOf(reset: string | undefined, nowMs: number): number | undefined {
  if (reset === undefined) return undefined;
  try {
    const at = Temporal.Instant.from(reset).epochMilliseconds;
    if (at > nowMs) return at;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  throw new EnrollmentFailure(
    "invalid-arguments",
    "--reset names a future instant",
  );
}

function namedRunner(config: HostConfig, name?: string) {
  const runner = config.runners.find((runner) => runner.name === name);
  if (!runner)
    throw new EnrollmentFailure(
      "invalid-arguments",
      "Name a configured runner with --runner",
    );
  return runner;
}

function clearLimit(config: HostConfig, name?: string) {
  const runner = namedRunner(config, name);
  using _alone = holdAlone(join(config.state, `${config.instance}.lock`));
  const waits = accountWaits(config);
  const unitSignIn = takeSignIn();
  const uses = accountUses(config.runners, unitSignIn, (each) =>
    signInFile(each, unitSignIn),
  );
  // The wait may still be filed under the file its sign-in led to before.
  followSignIns(config, waits, uses);
  const key = accountWaitKey(runner, signInFile(runner, unitSignIn));
  const members = uses.filter((use) => use.key === key);
  waits.migrate(
    key,
    members.map((use) => ({ ...use, windows: quotaWindows(use.runner) })),
    clock.now(),
  );
  waits.clear(key);
  log("account-limit-cleared", {
    runner: runner.name,
    runners: members
      .map((use) => use.runner.name)
      .sort((left, right) => left.localeCompare(right)),
  });
}

function report(
  config: HostConfig,
  options: { runner?: string; reset?: string },
) {
  const runner = namedRunner(config, options.runner);
  const nowMs = clock.now();
  const reset = resetOf(options.reset, nowMs);
  const untilMs = reportLimit(config, runner, nowMs, reset);
  log("runner-limit-reported", {
    runner: runner.name,
    until: Temporal.Instant.fromEpochMilliseconds(untilMs).toString(),
  });
}

function printFailures(config: HostConfig) {
  for (const failure of readFailures(config, clock.now(), (file) =>
    console.error(`unreadable: ${file}`),
  ))
    console.log(JSON.stringify(failure));
}

function perform(
  command: Command,
  file: string,
  reportOptions: Parameters<typeof report>[1],
): Promise<void> | void {
  const config = readHostConfig(file);
  switch (command) {
    case "report-limit":
      return report(config, reportOptions);
    case "failures":
      return printFailures(config);
    case "clear-limit":
      return clearLimit(config, reportOptions.runner);
    case "run":
      if (!isInUnit())
        throw new EnrollmentFailure(
          "invalid-arguments",
          "Only the unit starts the loop, because it ends what the loop cannot",
        );
      handOver(config, process.argv[1] ?? "");
      return follow(
        config,
        (hub, time, hostId) => hostEffects(config, hostId, hub, time, log),
        file,
      );
    case "pause":
      writePrivate(config.pauseFile, "");
      return log("paused");
    case "resume":
      endPauses(config.pauseFile);
      return log("resumed");
    case "unit": {
      // A release's own folder goes away some upgrades later.
      const program =
        config.installation === undefined
          ? realpathSync(process.argv[1] ?? "")
          : stableEntry(config.installation);
      const runtime = [process.execPath, "--no-install", "--no-env-file"];
      const command = [...runtime, program, "run", "--config", resolve(file)];
      const signInFile = join(config.state, "agent.env");
      process.stdout.write(hostUnit({ command, program, signInFile }));
    }
  }
}

const configOption = { config: { type: "string" } } as const;
const runnerOption = { ...configOption, runner: { type: "string" } } as const;
const limitOption = { ...runnerOption, reset: { type: "string" } } as const;

function optionsFor(
  command: Command,
): typeof configOption & Partial<Omit<typeof limitOption, "config">> {
  switch (command) {
    case "report-limit":
      return limitOption;
    case "clear-limit":
      return runnerOption;
    default:
      return configOption;
  }
}

export async function host(command: Command, args: string[]) {
  try {
    const { config, runner, reset } = parseArgs({
      args,
      options: optionsFor(command),
    }).values;
    if (!config)
      throw new EnrollmentFailure(
        "invalid-arguments",
        "Name the configuration file with --config",
      );
    await perform(command, config, {
      ...(typeof runner === "string" ? { runner } : {}),
      ...(typeof reset === "string" ? { reset } : {}),
    });
  } catch (error) {
    console.error(
      error instanceof EnrollmentFailure || error instanceof HubRefusal
        ? `${error.code}: ${error.message}`
        : error instanceof SettingsProblem
          ? `invalid-settings: ${error.message}`
          : error instanceof StillRunning
            ? `still-running: ${error.message}`
            : error,
    );
    // The unit ends whatever this process could not account for.
    process.exitCode = 1;
  }
}
