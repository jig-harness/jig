// Scope: the root step that looks at what an earlier run saved, started through
// sudo by main.ts. Its arguments hold names only. It prints one line of JSON
// with states and days, never a value.
import { basename } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { type Accounts, accountsProblem, readAccounts } from "./accounts.ts";
import { runCommand } from "./commands.ts";
import { type HubInstallLayout, layoutWith, pathsOf } from "./layout.ts";
import { lookAtSaved, type SavedReport } from "./saved.ts";
import { HubInstallError, lockedFile } from "./staging.ts";

const USAGE =
  "usage: sudo bun --no-env-file tools/hub-install/saved-privileged.ts --installed <dir> --repository <owner/name>";

/** The two accounts, as the installer made them. */
function installedAccounts(layout: HubInstallLayout): Accounts {
  const { hub, agents } = readAccounts(runCommand, layout);
  if (!hub || !agents)
    throw new HubInstallError("This machine has no installed Hub");
  const problem = accountsProblem(layout, { hub, agents });
  if (problem !== undefined) throw new HubInstallError(problem);
  return { hub, agents };
}

function look(installed: string, repository: string): Promise<SavedReport> {
  if (!/^[0-9a-f]{40}$/.test(basename(installed)))
    throw new HubInstallError("Expected an installed copy named by its commit");
  const layout = layoutWith({});
  return lockedFile(layout.lockFile, () =>
    lookAtSaved({
      installed,
      repository,
      layout,
      paths: pathsOf(layout),
      accounts: installedAccounts(layout),
      runner: runCommand,
      bun: process.execPath,
    }),
  );
}

if (import.meta.main)
  cli(async () => {
    const { values } = strictOptions(
      {
        options: {
          installed: { type: "string" },
          repository: { type: "string" },
        },
      },
      USAGE,
    );
    const { installed, repository } = values;
    if (!installed || !repository || process.getuid?.() !== 0)
      throw new HubInstallError(USAGE);
    console.log(JSON.stringify(await look(installed, repository)));
    return 0;
  });
