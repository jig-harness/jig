// Scope: run the privileged part of the installer as root, for an already
// copied `/opt/jig/<commit>` directory. The copy step runs before this.
import { cli, strictOptions } from "../../lib/cli.ts";
import { setupHub } from "./hub.ts";
import { HubInstallError } from "./staging.ts";

const USAGE =
  "usage: bun --no-env-file tools/hub-install/setup.ts --installed <path> [--oidc-file path]";

export async function setupCommand(args: readonly string[]) {
  const { values } = strictOptions(
    {
      args: [...args],
      options: {
        installed: { type: "string" },
        "oidc-file": { type: "string" },
      },
    },
    USAGE,
  );
  if (!values.installed || process.getuid?.() !== 0)
    throw new HubInstallError(USAGE);
  return await setupHub({
    installed: values.installed,
    ...(values["oidc-file"] ? { oidcFile: values["oidc-file"] } : {}),
  });
}

if (import.meta.main)
  cli(async () => {
    const result = await setupCommand(process.argv.slice(2));
    console.log(JSON.stringify(result));
    return 0;
  });
