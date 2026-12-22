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
import type { HostPorts } from "./attempt.ts";
import { type HostConfig, readHostConfig } from "./config.ts";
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
import { hostEffects, type ResumePublication } from "./publication.ts";
import { reportLimit, storedLimits } from "./quotas.ts";
import { SIGN_IN_VARS, signInFile } from "./runners.ts";
import { openSlots } from "./slot.ts";
import { hostUnit, REPLACED } from "./unit.ts";

const COMMANDS = [
  "run",
  "pause",
  "resume",
  "unit",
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
  | "over"
  | "linear"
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
): Promise<void> {
  const signIn = takeSignIn();
  const state = openEnrollmentState(config.state, config.instance);
  const digest = measureProgram(import.meta.dir);
  const installed = config.installation
    ? measureInstalled(config, digest)
    : undefined;
  using _alone = holdAlone(join(config.state, `${config.instance}.lock`));
  // Found out now and not by the first attempt, which it would spend.
  limitAgents(config.agentLimits, log);
  await openGroup("check")?.clear(clock);
  const lifecycle = hostLifecycle(state, digest, clock, installed);
  const hub = hostHub(state, clock, {
    greet: (incarnation) => lifecycle.greet(incarnation).then(() => undefined),
  });
  const shutdown = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => shutdown.abort());
  const hostEffects = effects(hub, clock, state.current().hostId);
  const isOver = await runHost(
    {
      ...hostEffects,
      signIn,
      config,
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
  const limits = storedLimits(config);
  const unitSignIn = takeSignIn();
  const credential = signInFile(runner, unitSignIn);
  const file = limits.fileOf(runner, credential);
  const unsettled = hostSlots(config)
    .held()
    .some((slot) => {
      const held = slot.read();
      if (held?.phase !== "launched" || !held.refused?.runner) return false;
      const owner = config.runners.find(
        ({ name }) => name === held.refused?.runner,
      );
      return (
        owner && limits.fileOf(owner, signInFile(owner, unitSignIn)) === file
      );
    });
  if (unsettled)
    throw new EnrollmentFailure(
      "invalid-arguments",
      "Let the dispatcher settle the saved refusal before clearing this limit",
    );
  limits.clear(runner, credential);
  log("runner-limit-cleared", { runner: runner.name });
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

function perform(
  command: Command,
  file: string,
  reportOptions: Parameters<typeof report>[1],
): Promise<void> | void {
  const config = readHostConfig(file);
  switch (command) {
    case "report-limit":
      return report(config, reportOptions);
    case "clear-limit":
      return clearLimit(config, reportOptions.runner);
    case "run":
      if (!isInUnit())
        throw new EnrollmentFailure(
          "invalid-arguments",
          "Only the unit starts the loop, because it ends what the loop cannot",
        );
      return follow(config, (hub, time, hostId) =>
        hostEffects(config, hostId, hub, time, log),
      );
    case "pause":
      writePrivate(config.pauseFile, "");
      return log("paused");
    case "resume":
      endPauses(config.pauseFile);
      return log("resumed");
    case "unit": {
      const program = realpathSync(process.argv[1] ?? "");
      const runtime = [process.execPath, "--no-install", "--no-env-file"];
      const command = [...runtime, program, "run", "--config", resolve(file)];
      process.stdout.write(hostUnit(command, join(config.state, "agent.env")));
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
