// Scope: the systemd user unit that holds the dispatcher and every process it
// starts. Whatever ends the dispatcher, systemd then kills what is left of the
// unit, and only after that starts it again. An agent that cannot be stopped
// any other way is stopped by that.

import { IN_UNIT } from "./process.ts";
import { SIGN_IN_VARS } from "./runners.ts";

/** The exit code of a dispatcher that another process replaced. */
export const REPLACED = 3;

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

/** Becomes the dispatcher, so that the unit's main process is the dispatcher
 * itself. Without a usable runtime and program it waits as long as it takes: a
 * disk can be mounted late, and nobody starts a failed host again by itself. It
 * looks every five seconds and says so every five minutes. Systemd read the
 * sign-in and every other setting before the wait, perhaps from the same late
 * disk, so a start that waited ends with an error and systemd makes a new one,
 * which reads them again. An empty file, as a copy onto a full disk leaves it,
 * would run as an empty script and end well. The agent's sign-in is for the
 * dispatcher alone, so `sleep` runs without it. */
const START = [
  "program=$1; looks=0; shift",
  "while :; do unusable=",
  '{ [ -r "$program" ] && [ -s "$program" ]; } || unusable=$program',
  '{ [ -x "$1" ] && [ -s "$1" ]; } || unusable=$1',
  '[ -n "$unusable" ] || break',
  '[ $((looks % 60)) -ne 0 ] || printf "%s\\n" "program-unusable: $unusable is missing, empty or closed to this user, so no dispatcher runs. Install the dispatcher again, and it starts by itself within seconds. If its path or the path of bun changed, print the unit again." >&2',
  "looks=$((looks + 1))",
  `(unset ${[...SIGN_IN_VARS].join(" ")}; exec sleep 5) || exit; done`,
  '[ $looks -eq 0 ] || { echo "program-back: the program is usable again. This start ends with an error, so that systemd makes a new one, which reads the sign-in again." >&2; exit 1; }',
  'exec "$@"',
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
}

export const hostUnit = ({
  command,
  program,
  signInFile,
}: UnitParts): string => `[Unit]
Description=Jig dispatcher
Wants=network-online.target
After=network-online.target
# Every other end starts the dispatcher again, whatever limit the host sets.
StartLimitIntervalSec=0

[Service]
Environment=${IN_UNIT}=${UNIT_VERSION}
EnvironmentFile=-${bare(signInFile)}
# Becomes the dispatcher. While its program is missing or empty, it waits, and
# then ends with an error, so that a new start reads the settings again.
ExecStart=${["/bin/sh", "-c", START, "jig-dispatcher", program, ...command].map(quoted).join(" ")}
# Each agent gets a control group of its own below this one.
Delegate=yes
# The dispatcher is asked to end and ends its agents in order. Everything that
# is left in the unit after it, or after the time below, is killed.
KillMode=mixed
TimeoutStopSec=60
# Only a stop is meant to end the dispatcher, or its own word that another one
# replaced it. A damaged program can end with success as well.
Restart=always
RestartSec=5
RestartPreventExitStatus=${REPLACED}

[Install]
WantedBy=default.target
`;
