/**
 * The command lines of `jig dispatch`'s two loops that wake ticks, the change
 * probe (`probe-command.ts`) and the local loop (`local-command.ts`), and
 * the value `install --local-interval` takes; `cli.ts` places them.
 */
import {
  command,
  constant,
  message,
  object,
  option,
  text,
  type ValueParser,
} from "../shared/vendor/optique.mjs";
import {
  LOCAL_LOOP_DEFAULT_MS,
  localInterval,
} from "./lib/local-loop-config.ts";

/** The local loop's interval (`30s`, `1m`) in milliseconds: whole seconds, minutes or hours, within the loop's bounds. */
export const localIntervalValue: ValueParser<"sync", number> = {
  mode: "sync",
  metavar: "DURATION",
  placeholder: LOCAL_LOOP_DEFAULT_MS,
  parse: (input) => {
    const ms = localInterval(input, "The local loop's interval");
    return ms.ok
      ? { success: true, value: ms.value }
      : { success: false, error: [text(`${ms.failure.reason}.`)] };
  },
  format: (ms) => `${ms / 1000}s`,
};

export const probe = command(
  "probe",
  object({
    action: constant("probe"),
    jira: option("--jira", {
      description: message`Run only Jira's probe.`,
    }),
    apply: option("--apply", {
      description: message`Wake the tick of each repository that changed, and keep what the probe saw for the next one. Without it, the probe only says what it would wake, and writes nothing.`,
    }),
    json: option("--json", {
      description: message`Print the probe's report as JSON.`,
    }),
  }),
  {
    brief: message`Read for changes and show which repositories' ticks would wake.`,
    description: message`A dry run shows the forge's changes and, on hosts with Jira scopes, Jira's. With --apply, the forge's job wakes its repositories' ticks and keeps what it read. Pass --jira to run only Jira's probe, the command its own timer applies.`,
  },
);

export const local = command(
  "local",
  object({
    action: constant("local"),
    apply: option("--apply", {
      description: message`Write the local view to the state database and wake the tick of each repository where it saw what a tick would act on, printing nothing when it wakes nothing and the view with its wakes when it wakes a tick, unless --json asks for the view. With local_loop: false in the machine file it does nothing. Without it, the run only prints what it read and would wake.`,
    }),
    json: option("--json", {
      description: message`Print the local view as JSON.`,
    }),
  }),
  {
    brief: message`Read this host alone (its gauges, each recorded run's processes, the sessions) and wake the ticks that have something to act on.`,
    description: message`One run of the local loop, which its own timer runs every local_loop.interval: the gauges as the tick's load factor reads them, whether each recorded run's processes are alive, and each session's state, every value stamped with the time it was read. With --apply it writes that local view, which the dashboard shows beside the tick's line, and wakes a repository's tick for a run that is gone with no end recorded, a session that ended while its launch record is open, or a launch held for load that the gauges would now let start. It calls nothing outside the host and starts nothing itself.`,
  },
);
