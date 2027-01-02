// Scope: what a change of sets starts: the program of the new set, which
// checks that set and brings the machine files to its own form, and the
// installed dispatcher, which says what waits.
import { run } from "../../../../plugin/shared/proc.ts";
import { personEnv } from "../agent-env.ts";
import { refreshThroughInstalled } from "../machine-files.ts";
import { incompatible, ok } from "../refusal.ts";
import { now } from "../time.ts";
import type { SwitchPorts } from "./change.ts";
import { CHECK_COMMAND } from "./command-names.ts";
import { holdWhenNothingWaits } from "./dispatcher.ts";
import { runningCommands } from "./in-use.ts";
import { updateToolPlugins } from "./tool-update.ts";

/** A check reads a few hundred megabytes at most; a program that takes longer hangs. */
const CHECK_MAX_MS = 5 * 60_000;

export const realPorts: SwitchPorts = {
  now,
  async check(program, ms) {
    const seconds = Math.ceil(Math.min(ms, CHECK_MAX_MS) / 1000);
    const ran = await run([program, CHECK_COMMAND], {
      timeoutSec: seconds,
      env: personEnv(process.env),
    });
    if (ran.timedOut)
      return incompatible(`its check did not end within ${seconds} seconds`);
    return ran.code === 0
      ? ok(undefined)
      : incompatible(
          `its check ended with exit ${ran.code}: ${ran.stderr.trim().split("\n")[0] ?? ""}`,
        );
  },
  refresh: refreshThroughInstalled,
  updateTools: updateToolPlugins,
  holdWhenNothingWaits,
  runningCommands,
};
