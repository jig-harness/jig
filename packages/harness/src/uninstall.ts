// Scope: `jig uninstall`: previews what an install wrote on this machine and,
// with `--machine --yes`, removes the `gc` job and its entries, the `jig`
// command with its launcher copies, and the Codex hook. The installed harness
// folder and the record stay: the harness runs from them, and removing them is
// the person's own step.
import { consumerRoot } from "../../../plugin/shared/consumer.ts";
import { exclusiveInstallLock } from "../../../plugin/shared/gc-lock.ts";
import { removeCodexHook } from "./codex-hook.ts";
import { install as gcInstall } from "./gc/install.ts";
import { isDefaultHome } from "./machine-files.ts";
import { removeCommand } from "./path-command.ts";
import { harnessDir } from "./record.ts";

/** What `jig uninstall` was asked to do. */
export interface UninstallArguments {
  readonly machine: boolean;
  readonly confirm: boolean;
}

/** The reminder that the installed harness is left for a person to remove. */
const staysNote = (home: string): string =>
  `The installed harness stays in ${harnessDir(home)}; remove that folder yourself once nothing runs from it.`;

/** Runs `jig uninstall` for the Jig home `home`. */
export async function uninstallMain(
  args: UninstallArguments,
  home: string,
): Promise<number> {
  if (!args.machine) {
    console.log(
      "Nothing to remove without --machine: jig uninstall --machine --yes removes the gc job and its entries, the jig command with its launcher copies, and the Codex hook.",
    );
    console.log(staysNote(home));
    return 0;
  }
  console.log("== the gc job ==");
  const job = await gcInstall({
    repository: consumerRoot(),
    program: null,
    confirm: args.confirm,
    uninstall: true,
    machine: true,
  });
  if (job !== 0) return job;
  if (!isDefaultHome(home)) {
    console.log(
      "A trial install under another Jig home leaves the jig command and the Codex hook alone.",
    );
    return 0;
  }
  console.log("== the jig command ==");
  const command = removeCommand(home, { confirm: args.confirm });
  console.log(command.message);
  console.log("== the Codex hook ==");
  const hook = await exclusiveInstallLock(async () =>
    removeCodexHook({ confirm: args.confirm }),
  );
  console.log(hook.message);
  if (!args.confirm)
    console.log("Preview only. Repeat with --yes to remove it.");
  console.log(staysNote(home));
  return command.failed || hook.failed ? 1 : 0;
}
