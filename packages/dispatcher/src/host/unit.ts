// Scope: the systemd user unit that holds the dispatcher and every process it
// starts. Whatever ends the dispatcher, systemd then kills what is left of the
// unit, and only after that starts it again. An agent that cannot be stopped
// any other way is stopped by that.

import { IN_UNIT } from "./process.ts";
import { SIGN_IN_VARS } from "./runners.ts";

/** The exit code of a dispatcher that another process replaced. */
export const REPLACED = 3;

/** The exit code of a start that found no installed program (EX_NOINPUT).
 * Systemd starts the unit again after every other failure, so a crash and a
 * missing program must not look alike. */
const PROGRAM_MISSING = 66;

/** How long one start waits for the program, which an update of Jig takes away
 * for a moment. */
const PROGRAM_WAIT_SECONDS = 60;

/** Counts up when an installed unit has to be printed again. The first unit
 * said 1. Any value tells the dispatcher that it runs in its unit. */
const UNIT_VERSION = 2;

/** An upgrade of Jig leaves the installed unit as it was, so say that it is old. */
export function checkUnit(
  log: (event: string, details: { reason: string }) => void,
) {
  if (Number(process.env[IN_UNIT]) < UNIT_VERSION)
    log("unit-outdated", {
      reason: "Print the unit again, install it and restart the dispatcher",
    });
}

/** Waits for the runtime and the program, and then becomes the dispatcher, so
 * that the unit's main process is the dispatcher itself. The agent's sign-in
 * is for the dispatcher alone, so `sleep` runs without it. */
const START = [
  "program=$1; left=$2; said=; shift 2",
  "while :; do missing=",
  '[ -r "$program" ] || missing=$program',
  '[ -x "$1" ] || missing=$1',
  '[ -n "$missing" ] || exec "$@"',
  '[ "$left" -gt 0 ] || break',
  '[ -n "$said" ] || echo "program-missing: $missing is not there. Waiting $left seconds for it." >&2',
  "said=1; left=$((left - 1))",
  `(unset ${[...SIGN_IN_VARS].join(" ")}; exec sleep 1); done`,
  'echo "program-missing: $missing is not there, so systemd does not start this unit again. Install the dispatcher again and start the unit. If its path or the path of bun changed, print the unit again first." >&2',
  `exit ${PROGRAM_MISSING}`,
].join("; ");

/** One argument as systemd reads it: no expansion, whatever it holds. */
const quoted = (argument: string) =>
  `"${argument
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", "$$$$")}"`;

/** A path as `EnvironmentFile=` reads it, which takes no quotes. */
const bare = (path: string) => path.replaceAll("%", "%%");

interface UnitParts {
  /** The runtime and its arguments, which start `program`. */
  readonly command: readonly string[];
  readonly program: string;
  /** Holds the agent's sign-in as `NAME=value`. */
  readonly signInFile: string;
  readonly waitSeconds?: number;
}

export const hostUnit = ({
  command,
  program,
  signInFile,
  waitSeconds = PROGRAM_WAIT_SECONDS,
}: UnitParts): string => `[Unit]
Description=Jig dispatcher
Wants=network-online.target
After=network-online.target
# A crash always starts the dispatcher again, whatever limit the host sets.
StartLimitIntervalSec=0

[Service]
Environment=${IN_UNIT}=${UNIT_VERSION}
EnvironmentFile=-${bare(signInFile)}
# Waits up to ${waitSeconds} s for a missing program, and then fails with ${PROGRAM_MISSING}.
ExecStart=${["/bin/sh", "-c", START, "jig-dispatcher", program, String(waitSeconds), ...command].map(quoted).join(" ")}
# Each agent gets a control group of its own below this one.
Delegate=yes
# The dispatcher is asked to end and ends its agents in order. Everything that
# is left in the unit after it, or after the time below, is killed.
KillMode=mixed
TimeoutStopSec=60
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=${REPLACED} ${PROGRAM_MISSING}

[Install]
WantedBy=default.target
`;
