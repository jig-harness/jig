// Scope: `jig uninstall`: previews what an install wrote on this machine and,
// with `--machine --yes`, removes the `gc` job and its entries, the `jig`
// command with its launcher copies, and the Codex hook. The installed harness
// folder and the record stay: the harness runs from them, and removing them is
// the person's own step.
import { consumerRoot } from "../../../plugin/shared/consumer.ts";
import { exclusiveInstallLock } from "../../../plugin/shared/gc-lock.ts";
import { removeCodexHook } from "./codex-hook.ts";
import { install as gcInstall } from "./gc/install.ts";
import { jobNotToRemove } from "./gc/refresh-job.ts";
import { isDefaultHome, removeCommand } from "./path-command.ts";
import { harnessDir } from "./record.ts";

/** What `jig uninstall` was asked to do. */
export interface UninstallArguments {
  readonly machine: boolean;
  readonly confirm: boolean;
}

/** The reminder that the installed harness is left for a person to remove. */
const staysNote = (home: string): string =>
  `The installed harness stays in ${harnessDir(home)}; remove that folder yourself once nothing runs from it.`;

/** Removes the `gc` job and its entries, or says why this home leaves them. */
async function uninstallJob(confirm: boolean): Promise<number> {
  const kept = await jobNotToRemove();
  if (kept !== null) {
    console.log(`The gc job: ${kept}`);
    return 0;
  }
  return gcInstall({
    repository: consumerRoot(),
    program: null,
    confirm,
    uninstall: true,
    machine: true,
  });
}

/** Removes the Codex hook, which only the user's own Jig home has. */
async function uninstallHook(confirm: boolean, home: string): Promise<number> {
  if (!isDefaultHome(home)) {
    console.log("The Codex hook: it belongs to another Jig home and stays");
    return 0;
  }
  const hook = await exclusiveInstallLock(async () =>
    removeCodexHook({ confirm }),
  );
  console.log(hook.message);
  return hook.failed ? 1 : 0;
}

/** Runs `jig uninstall` for the Jig home `home`; a step that fails does not stop the others, and the first failure is the exit. */
export async function uninstallMain(
  args: UninstallArguments,
  home: string,
): Promise<number> {
  if (!args.machine) {
    console.log(
      "Nothing to remove without --machine: jig uninstall --machine --yes removes the gc job and its entries, the jig command with its launcher copies, and the Codex hook. To remove one repository from collection, run jig gc install --uninstall --repo <path> --yes.",
    );
    console.log(staysNote(home));
    return 0;
  }
  const { confirm } = args;
  console.log("== the gc job ==");
  const job = await uninstallJob(confirm);
  console.log("== the jig command ==");
  const command = await exclusiveInstallLock(async () =>
    removeCommand(home, { confirm }),
  );
  console.log(command.message);
  console.log("== the Codex hook ==");
  const hook = await uninstallHook(confirm, home);
  if (!confirm) console.log("Preview only. Repeat with --yes to remove it.");
  console.log(staysNote(home));
  return [job, command.failed ? 1 : 0, hook].find((code) => code !== 0) ?? 0;
}
