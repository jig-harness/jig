// Scope: the systemd user unit that holds the dispatcher and every process it
// starts. Whatever ends the dispatcher, systemd then kills what is left of the
// unit, and only after that starts it again. An agent that cannot be stopped
// any other way is stopped by that.

import { IN_UNIT } from "./process.ts";

/** The exit code of a dispatcher that another process replaced. */
export const REPLACED = 3;

/** One argument as systemd reads it: no expansion, whatever it holds. */
const quoted = (argument: string) =>
  `"${argument
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", "$$$$")}"`;

/** A path as `EnvironmentFile=` reads it, which takes no quotes. */
const bare = (path: string) => path.replaceAll("%", "%%");

/** `signInFile` holds the agent's sign-in as `NAME=value`. */
export const hostUnit = (
  command: readonly string[],
  signInFile: string,
): string => `[Unit]
Description=Jig dispatcher
Wants=network-online.target
After=network-online.target

[Service]
Environment=${IN_UNIT}=1
EnvironmentFile=-${bare(signInFile)}
ExecStart=${command.map(quoted).join(" ")}
# Each agent gets memory, swap and task limits in its own control group.
Delegate=memory pids
# The dispatcher is asked to end and ends its agents in order. Everything that
# is left in the unit after it, or after the time below, is killed.
KillMode=mixed
TimeoutStopSec=60
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=${REPLACED}

[Install]
WantedBy=default.target
`;
