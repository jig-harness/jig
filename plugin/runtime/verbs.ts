/**
 * The lifecycle verbs of the `jig` command: `install`, `uninstall`,
 * `upgrade` and `doctor`. `install` and `uninstall` write and remove the
 * `jig` command on `PATH` and the Codex hook, `upgrade` acts on the plugin
 * and the command (`upgrade.ts`; `--scheduled` is the launcher's:
 * `scheduled-upgrade.ts`), and `doctor` checks the machine (`doctor.ts`).
 */
import { ExitError, failureExit, USAGE_EXIT } from "../shared/cli.ts";
import { userConfigPath } from "../shared/config-layers.ts";
import type { VerbArguments } from "./verb-commands.ts";

export type { VerbArguments };

export interface VerbContext {
  /** The running `jig.ts`. */
  script: string;
}

/** `jig install --no-upgrade`: the opt-out's preview, then, with `confirm`, the opt-out written. */
async function optOut(confirm: boolean): Promise<void> {
  console.log("== the scheduled upgrade ==");
  if (!confirm) {
    console.log(
      `jig upgrade --scheduled changes nothing: upgrade.enabled: false is written to ${userConfigPath()}`,
    );
    return;
  }
  const { recordOptOut } = await import("./upgrade-record.ts");
  const path = await recordOptOut();
  console.log(
    `Wrote upgrade.enabled: false to ${path}: jig upgrade --scheduled changes nothing`,
  );
}

type Upgrade = Extract<VerbArguments, { verb: "upgrade" }>;

/** `jig upgrade --scheduled`, refused with what it does not take; or `jig upgrade`. */
async function upgradeOf(args: Upgrade, context: VerbContext): Promise<number> {
  const programs = {
    ...(args.claudeProgram === undefined ? {} : { claude: args.claudeProgram }),
    ...(args.codexProgram === undefined ? {} : { codex: args.codexProgram }),
  };
  if (!args.scheduled) {
    if (Object.keys(programs).length > 0)
      throw new ExitError(
        USAGE_EXIT,
        "--claude-program and --codex-program go with --scheduled",
      );
    const { upgradeVerb } = await import("./upgrade.ts");
    return upgradeVerb(args, context);
  }
  const { harness, channel, source, jobsOnly } = args;
  if (
    harness !== undefined ||
    channel !== undefined ||
    source !== undefined ||
    jobsOnly
  )
    throw new ExitError(
      USAGE_EXIT,
      "--scheduled upgrades on the channel each harness follows: it takes no --claude, --codex, --channel, --source or --jobs-only",
    );
  const { scheduledUpgradeVerb } = await import("./scheduled-upgrade.ts");
  return scheduledUpgradeVerb(programs, { script: context.script });
}

/** `jig install`: the opt-out when asked, then the `jig` command. */
async function installVerb(
  args: Extract<VerbArguments, { verb: "install" }>,
  context: VerbContext,
): Promise<number> {
  const { checkCommandPath, installCommand } = await import(
    "./path-command.ts"
  );
  const free = checkCommandPath();
  if (!free.ok) return failureExit(free.failure);
  if (process.platform === "win32") {
    const { checkLauncherResolves } = await import("./launcher-files.ts");
    const resolves = await checkLauncherResolves();
    if (!resolves.ok) return failureExit(resolves.failure);
  }
  if (args.noUpgrade) await optOut(args.confirm);
  console.log("== the jig command ==");
  return installCommand({ confirm: args.confirm, script: context.script });
}

/** `jig uninstall`: the jig command and the Codex hook, with `--machine`. */
async function uninstallVerb(
  args: Extract<VerbArguments, { verb: "uninstall" }>,
): Promise<number> {
  if (!args.machine) {
    console.log(
      "Nothing to remove without --machine: jig uninstall --machine --yes removes the jig command and the Codex hook.",
    );
    return 0;
  }
  const [{ removeCommand }, { exclusiveInstallLock }, { removeCodexHook }] =
    await Promise.all([
      import("./path-command.ts"),
      import("../shared/gc-lock.ts"),
      import("./codex-hook.ts"),
    ]);
  console.log("== the jig command ==");
  const removed = removeCommand({ confirm: args.confirm });
  console.log("== the Codex hook ==");
  const hook = await exclusiveInstallLock(async () =>
    removeCodexHook({ confirm: args.confirm }),
  );
  console.log(hook.message);
  return removed !== 0 ? removed : hook.failed ? 1 : 0;
}

export async function runVerb(
  args: VerbArguments,
  context: VerbContext,
): Promise<number> {
  switch (args.verb) {
    case "install":
      return installVerb(args, context);
    case "uninstall":
      return uninstallVerb(args);
    case "upgrade":
      return upgradeOf(args, context);
    case "doctor": {
      const { doctorVerb } = await import("./doctor.ts");
      return doctorVerb(args, context);
    }
  }
}
