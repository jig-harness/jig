// Scope: `switch`, which takes a host out of work so that its packages can be
// replaced. It stops new claims, waits until nothing is under way and asks the
// Hub for the one permission of the reserved step. It installs nothing. The next
// start of the dispatcher reports what it runs, and that settles the switch.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import { type HostClock, randomId } from "@jig/protocol/hub-client";
import {
  isSwitchReply,
  SWITCH_PATH,
  type SwitchReply,
} from "@jig/protocol/rolling-upgrade-host";
import { hostLifecycle } from "../enrollment/lifecycle.ts";
import {
  type EnrollmentState,
  openEnrollmentState,
} from "../enrollment/state.ts";
import { readPrivate, writePrivate } from "../private-file.ts";
import { type HostConfig, readHostConfig } from "./config.ts";
import { hostHub, mayAnswerLater } from "./hub.ts";
import { readReport } from "./installed.ts";
import { openSlots } from "./slot.ts";

const RETRY_MS = 5_000;

const failure = (what: string) =>
  new EnrollmentFailure("invalid-arguments", what);

type Permission = SwitchReply["payload"];
type Log = (event: string, details?: object) => void;

interface Reserved {
  readonly generation: number;
  readonly reservationId: string;
  readonly toStep: string;
  readonly expiresAtMs: number;
}

/** The step the Hub reserved for the dispatcher that serves this host now. This
 * command may run after somebody replaced the files on disk, so it repeats what
 * that dispatcher reported and measures nothing itself. */
async function reservedStep(
  config: HostConfig,
  state: EnrollmentState,
  clock: HostClock,
): Promise<Reserved> {
  const report = readReport(config);
  const { incarnation, nextIncarnation } = state.current();
  if (report?.incarnation !== incarnation || nextIncarnation !== undefined)
    throw failure(
      "The dispatcher that serves this host has not reported its packages. Name the installation record in the configuration and start it",
    );
  const { rollout } = await hostLifecycle(
    state,
    report.installed.dispatcher.slice("sha256:".length),
    clock,
    report.installed,
  ).status();
  if (!rollout) throw failure("This Hub takes part in no rolling upgrade");
  const { reservation, generation, step } = rollout;
  if (!reservation)
    throw failure(
      `The Hub reserved no step for this host, which stands at ${step ?? "no step of a rollout"}`,
    );
  return { ...reservation, generation };
}

/** One look at the attempts and one question to the Hub: the permission, or
 * what this host still waits for. */
function asking(
  config: HostConfig,
  state: EnrollmentState,
  { generation, reservationId }: Reserved,
  clock: HostClock,
) {
  const hub = hostHub(state, clock);
  const slots = openSlots(
    join(config.state, `${config.instance}.attempts`),
    join(config.state, `${config.instance}.attempt.json`),
  );
  const isBusy = () => slots.held().length > 0;
  return async (): Promise<Permission | string> => {
    const attempts = "the attempts of this host";
    if (isBusy()) return attempts;
    const message = {
      kind: "rollout.switch",
      v: 1,
      id: randomId(),
      payload: { reservationId, generation },
    };
    try {
      const { payload } = await hub.client.signed(
        SWITCH_PATH,
        message,
        hub.self(),
        isSwitchReply,
      );
      // An offer that was on its way may have been claimed just before. The Hub
      // refuses each later claim, so the next look finds nothing new.
      return isBusy() ? attempts : payload;
    } catch (error) {
      if (!mayAnswerLater(error)) throw error;
      return error instanceof Error ? error.message : String(error);
    }
  };
}

/** Wait until this host holds no attempt and the Hub gives its permission. */
async function permitted(
  ask: () => Promise<Permission | string>,
  { expiresAtMs }: Reserved,
  clock: HostClock,
  stop: AbortSignal,
  log: Log,
): Promise<Permission> {
  let said = "";
  for (;;) {
    if (stop.aborted) throw failure("The switch was given up");
    if (said && clock.now() >= expiresAtMs)
      throw failure(
        `The reservation ran out while this host waited for ${said}`,
      );
    const answer = await ask();
    if (typeof answer !== "string") {
      if (!stop.aborted) return answer;
      throw failure(
        "The switch was given up. The Hub had permitted it, and gives this host no new work until the permission ends",
      );
    }
    if (answer !== said) log("switch-waiting", { for: answer });
    said = answer;
    await clock.sleep(
      Math.max(0, Math.min(RETRY_MS, expiresAtMs - clock.now())),
    );
  }
}

/** Take this host out of work for the step that the Hub reserved for it. It then
 * stays paused. Without a permission it goes on as it was. */
export async function prepareSwitch(
  config: HostConfig,
  clock: HostClock,
  stop: AbortSignal,
  log: Log,
): Promise<Permission> {
  const state = openEnrollmentState(config.state, config.instance);
  const reserved = await reservedStep(config, state, clock);
  // An operator's pause is empty. One of a `switch` names it, so that whoever
  // gives up ends only the pause that is still its own. With the permission it
  // names none, so that no other `switch` ends it while packages are replaced.
  const before = readPrivate(config.pauseFile);
  const mine = `switch ${randomId()}`;
  if (before === undefined || before.startsWith("switch "))
    writePrivate(config.pauseFile, mine);
  try {
    log("switch-paused", { toStep: reserved.toStep });
    const ask = asking(config, state, reserved, clock);
    const permission = await permitted(ask, reserved, clock, stop, log);
    if (readPrivate(config.pauseFile) !== "")
      writePrivate(config.pauseFile, "permitted");
    return permission;
  } catch (error) {
    if (readPrivate(config.pauseFile) === mine)
      rmSync(config.pauseFile, { force: true });
    throw error;
  }
}

export async function switchPackages(args: string[]) {
  const log: Log = (event, details) =>
    console.log(JSON.stringify({ event, ...details }));
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => stop.abort());
  try {
    const { config } = parseArgs({
      args,
      options: { config: { type: "string" } },
    }).values;
    if (!config) throw failure("Name the configuration file with --config");
    const clock: HostClock = {
      now: () => Temporal.Now.instant().epochMilliseconds,
      sleep: (ms) =>
        sleep(ms, undefined, { signal: stop.signal }).catch(() => undefined),
    };
    log(
      "switch-permitted",
      await prepareSwitch(readHostConfig(config), clock, stop.signal, log),
    );
  } catch (error) {
    console.error(
      error instanceof EnrollmentFailure || error instanceof HubRefusal
        ? `${error.code}: ${error.message}`
        : error,
    );
    process.exitCode = 1;
  }
}
