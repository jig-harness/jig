// Scope: the commands of the host's loop. `run` is what the unit starts, and
// its events go to standard output as one JSON line each.
import { realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { measureProgram } from "@jig/protocol/package-digest";
import { EnrollmentFailure, HubRefusal } from "../enrollment/failure.ts";
import type { HostClock } from "../enrollment/hub-client.ts";
import { hostLifecycle } from "../enrollment/lifecycle.ts";
import { openEnrollmentState } from "../enrollment/state.ts";
import { writePrivate } from "../private-file.ts";
import type { HostPorts } from "./attempt.ts";
import { type HostConfig, readHostConfig } from "./config.ts";
import { hostHub } from "./hub.ts";
import { runHost } from "./loop.ts";
import { holdAlone, isInUnit, StillRunning } from "./process.ts";
import { openSlot } from "./slot.ts";
import { hostUnit, REPLACED } from "./unit.ts";

const COMMANDS = ["run", "pause", "resume", "unit"] as const;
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
) => Pick<HostPorts, "ledger" | "finish">;

/** Run the loop until the unit stops it. */
export async function follow(
  config: HostConfig,
  effects: Effects,
): Promise<void> {
  const state = openEnrollmentState(config.state, config.instance);
  const digest = measureProgram(import.meta.dir);
  using _alone = holdAlone(join(config.state, `${config.instance}.lock`));
  const hub = hostHub(state, clock);
  const shutdown = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => shutdown.abort());
  const isOver = await runHost(
    {
      ...effects(hub, clock),
      config,
      hub,
      slot: openSlot(join(config.state, `${config.instance}.attempt.json`)),
      async takeOver() {
        const host = hostLifecycle(state, digest, clock);
        hub.speakAs((await host.restart()).incarnation);
      },
      clock,
      log,
    },
    shutdown.signal,
  );
  if (!isOver) process.exitCode = REPLACED;
}

function perform(command: Command, file: string): Promise<void> | void {
  const config = readHostConfig(file);
  switch (command) {
    case "run":
      if (!isInUnit())
        throw new EnrollmentFailure(
          "invalid-arguments",
          "Only the unit starts the loop, because it ends what the loop cannot",
        );
      return follow(config, () => ({ finish: () => Promise.resolve() }));
    case "pause":
      writePrivate(config.pauseFile, "");
      return log("paused");
    case "resume":
      rmSync(config.pauseFile, { force: true });
      return log("resumed");
    case "unit": {
      const program = realpathSync(process.argv[1] ?? "");
      const runtime = [process.execPath, "--no-install", "--no-env-file"];
      const command = [...runtime, program, "run", "--config", resolve(file)];
      process.stdout.write(hostUnit(command));
    }
  }
}

export async function host(command: Command, args: string[]) {
  try {
    const { config } = parseArgs({
      args,
      options: { config: { type: "string" } },
    }).values;
    if (!config)
      throw new EnrollmentFailure(
        "invalid-arguments",
        "Name the configuration file with --config",
      );
    await perform(command, config);
  } catch (error) {
    console.error(
      error instanceof EnrollmentFailure || error instanceof HubRefusal
        ? `${error.code}: ${error.message}`
        : error instanceof StillRunning
          ? `still-running: ${error.message}`
          : error,
    );
    // The unit ends whatever this process could not account for.
    process.exitCode = 1;
  }
}
