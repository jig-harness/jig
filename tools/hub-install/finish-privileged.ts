// Scope: the last root step, started through sudo by main.ts after the agents'
// setup, or by a person who gives access to the dashboard or lets the machine
// join later. Its arguments hold names only, no secret.
import { cli, strictOptions } from "../../lib/cli.ts";
import { finishSetup } from "./finish.ts";
import { HubInstallError } from "./staging.ts";

const USAGE =
  "usage: sudo bun --no-env-file tools/hub-install/finish-privileged.ts --installed <dir> --repository <owner/name> [--dashboard-login <name>] [--join <owner/name>]";

if (import.meta.main)
  cli(async () => {
    const { values } = strictOptions(
      {
        options: {
          installed: { type: "string" },
          repository: { type: "string" },
          "dashboard-login": { type: "string" },
          join: { type: "string" },
        },
      },
      USAGE,
    );
    const { installed, repository } = values;
    if (!installed || !repository || process.getuid?.() !== 0)
      throw new HubInstallError(USAGE);
    await finishSetup({
      installed,
      repository,
      dashboardLogin: values["dashboard-login"],
      join: values.join,
    });
    return 0;
  });
