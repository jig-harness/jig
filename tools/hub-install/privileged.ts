// Scope: the one root step started through sudo by main.ts. It copies the
// built programs and then creates the accounts, settings, services and
// private boundary, printing the outcome for the unprivileged side.
import { cli } from "../../lib/cli.ts";
import { setupHub } from "./hub.ts";
import { INSTALL_ROOT, installPrograms } from "./install.ts";
import { HubInstallError } from "./staging.ts";

if (import.meta.main)
  cli(async () => {
    const [commit, built, oidcFile, ...extra] = process.argv.slice(2);
    if (process.getuid?.() !== 0 || !commit || extra.length > 0)
      throw new HubInstallError(
        "The privileged installer step requires root and a commit",
      );
    const installed = await installPrograms(
      INSTALL_ROOT,
      0,
      commit,
      built || undefined,
    );
    const result = await setupHub({
      installed,
      ...(oidcFile ? { oidcFile } : {}),
    });
    console.log(JSON.stringify(result));
    return 0;
  });
