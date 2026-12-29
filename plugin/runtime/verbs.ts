/**
 * The lifecycle verbs of the `jig` command: `install`, `uninstall`,
 * `upgrade`, `doctor`, `status`, `receipts` and `run`. Each acts on the
 * components it names or, with none named, on every registered one, in the
 * order `jig.ts` registers them, and reaches a component only through
 * `Component` (`component.ts`): a third component joins with no change here.
 * `upgrade` acts on the plugin and every installed job (`upgrade.ts`;
 * `--scheduled` is the launcher's, before each job: `scheduled-upgrade.ts`),
 * and `doctor` checks the machine before the components it names
 * (`doctor.ts`).
 * A component's own work stays under its name (`jig gc --collect`,
 * `jig dispatch --apply`).
 *
 * `install` and `run` with no component named leave out a component whose
 * opt-in is missing, and say why; named, it is the component's own install or
 * run that refuses. A verb over several components stops at the first that
 * fails, with its exit code, so what follows it is left as it was.
 */
import { ExitError, failureExit, USAGE_EXIT } from "../shared/cli.ts";
import { userConfigPath } from "../shared/config-layers.ts";
import type { Component } from "./component.ts";
import { formatStatus } from "./job-status.ts";
import type { VerbArguments } from "./verb-commands.ts";

export type { VerbArguments };

export interface VerbContext {
  /** The registered components, in the order the verbs act on them. */
  components: readonly Component[];
  /** Lazy component loader used by `upgrade --scheduled` so withheld ticks avoid loading components. */
  loadComponents?: () => Promise<readonly Component[]>;
  /** The running `jig.ts`. */
  script: string;
  /** The platform the verbs run on; Windows has no scheduler for a component's job. */
  platform?: NodeJS.Platform;
  /** Runs a `jig` command line in this process: how `run` starts a timer's command. */
  run(argv: readonly string[]): Promise<number>;
}

/** The components `names` selects, in registration order; all of them when none is named. */
function selection(
  names: readonly string[],
  components: readonly Component[],
): readonly Component[] {
  return names.length === 0
    ? components
    : components.filter((component) => names.includes(component.name));
}

/**
 * Runs `step` for each component `names` selects, in turn, stopping at the
 * first that does not exit 0. Given `skip`, a component whose opt-in is
 * missing is left out when none is named, and `skip` says why in its place.
 */
async function each(
  names: readonly string[],
  components: readonly Component[],
  step: (component: Component) => Promise<number>,
  skip?: (line: string) => void,
): Promise<number> {
  for (const component of selection(names, components)) {
    const missing =
      skip !== undefined && names.length === 0
        ? component.missingOptIn()
        : null;
    if (missing !== null) {
      skip?.(`${component.name}: skipped: ${missing}`);
      continue;
    }
    const code = await step(component);
    if (code !== 0) return code;
  }
  return 0;
}

/**
 * The longest the jig command lets one invocation run: every component's
 * budget added, since `jig run` works through the components in turn and
 * `jig gc` is bounded by collection's own default (a lock wait and two hours
 * of work) where its job names none.
 */
async function commandDeadlineSec(
  components: readonly Component[],
): Promise<number> {
  const { collectionDeadlineMs } = await import("./launcher.ts");
  // Collection's own default, never the enclosing command's saved deadline:
  // reinstalling through the installed command would otherwise add it again.
  const own = Math.ceil(
    collectionDeadlineMs({
      ...process.env,
      JIG_LAUNCHER_DEADLINE_SEC: undefined,
    }) / 1000,
  );
  // A resident job (restarted after it exits) runs until stopped, never
  // through the command, so its day-long deadline is no command's budget.
  return components
    .map((component) => component.job())
    .filter((job) => !("afterExit" in job.schedule && job.schedule.afterExit))
    .reduce((total, job) => total + (job.deadlineSec ?? own), 0);
}

const heading = (component: Component) =>
  console.log(`== ${component.name} ==`);

/**
 * Whether the verb leaves every component's job alone: jobs run on systemd,
 * launchd or cron, so on Windows only the command is written or removed.
 * Naming a component there is refused as the component refuses it.
 */
function withoutJobs(
  args: { components: readonly string[] },
  context: VerbContext,
): boolean {
  return (
    (context.platform ?? process.platform) === "win32" &&
    args.components.length === 0
  );
}

/** Prints each selected component's status; fails when a scheduler could not be read. */
async function statusVerb(
  args: { components: readonly string[]; json: boolean },
  components: readonly Component[],
): Promise<number> {
  const statuses = [];
  for (const component of selection(args.components, components))
    statuses.push(await component.status());
  console.log(
    args.json
      ? JSON.stringify(statuses, null, 2)
      : statuses.map(formatStatus).join("\n"),
  );
  // An unreadable scheduler is not an absent job: report the rest, then fail.
  return statuses.some((status) => status.error !== undefined) ? 1 : 0;
}

/** `jig install --no-upgrade`: the opt-out's preview, then, with `confirm`, the opt-out written. */
async function optOut(confirm: boolean): Promise<void> {
  console.log("== the scheduled upgrade ==");
  if (!confirm) {
    console.log(
      `The timers do not upgrade the plugin: upgrade.enabled: false is written to ${userConfigPath()}`,
    );
    return;
  }
  const { recordOptOut } = await import("./upgrade-record.ts");
  const path = await recordOptOut();
  console.log(
    `Wrote upgrade.enabled: false to ${path}: the timers do not upgrade the plugin`,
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
  return scheduledUpgradeVerb(programs, {
    components: context.loadComponents ?? context.components,
    script: context.script,
  });
}

/**
 * `--env` captures credentials the dispatcher's runs need, so it is refused
 * (exit 2) unless `dispatch` is the only component named: no other job gets them.
 */
function refuseEnvBeyondDispatch(
  args: Extract<VerbArguments, { verb: "install" }>,
): void {
  if (args.env.length === 0) return;
  if (
    args.components.length === 0 ||
    args.components.some((name) => name !== "dispatch")
  )
    throw new ExitError(
      USAGE_EXIT,
      "--env captures a variable for the dispatcher's jobs only: name it alone, jig install dispatch --env NAME",
    );
}

/** `jig install`: the opt-out when asked, each component's job, then the `jig` command. */
async function installVerb(
  args: Extract<VerbArguments, { verb: "install" }>,
  context: VerbContext,
): Promise<number> {
  const { components, script } = context;
  refuseEnvBeyondDispatch(args);
  const { checkCommandPath, installCommand } = await import(
    "./path-command.ts"
  );
  const free = checkCommandPath();
  if (!free.ok) return failureExit(free.failure);
  const jobless = withoutJobs(args, context);
  if (jobless) {
    console.log(
      "Scheduled jobs need macOS or Linux: writing the jig command only.",
    );
    const { checkLauncherResolves } = await import("./scheduler.ts");
    const resolves = await checkLauncherResolves();
    if (!resolves.ok) return failureExit(resolves.failure);
  }
  const code = jobless
    ? 0
    : await each(
        args.components,
        components,
        (component) => {
          heading(component);
          return component.install({
            repository: args.repository,
            confirm: args.confirm,
            script,
            ...(args.env.length === 0 ? {} : { env: args.env }),
          });
        },
        console.log,
      );
  if (code !== 0) return code;
  // Do not persist the opt-out until the selected install preflights and jobs
  // have succeeded: a refused component install must leave user settings alone.
  if (args.noUpgrade) await optOut(args.confirm);
  console.log("== the jig command ==");
  const deadlineSec = await commandDeadlineSec(components);
  return installCommand({
    confirm: args.confirm,
    script,
    ...(deadlineSec > 0 ? { deadlineSec } : {}),
  });
}

export async function runVerb(
  args: VerbArguments,
  context: VerbContext,
): Promise<number> {
  const { components, script } = context;
  switch (args.verb) {
    case "install":
      return installVerb(args, context);
    case "uninstall": {
      const code = withoutJobs(args, context)
        ? 0
        : await each(args.components, components, (component) => {
            heading(component);
            return component.uninstall({
              repository: args.repository,
              confirm: args.confirm,
              machine: args.machine,
              script,
            });
          });
      if (code !== 0 || !args.machine || args.components.length > 0)
        return code;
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
    case "upgrade":
      return upgradeOf(args, context);
    case "doctor": {
      const { doctorVerb } = await import("./doctor.ts");
      return doctorVerb(args, context);
    }
    case "status":
      return statusVerb(args, components);
    case "receipts":
      return (
        components.find(
          (component) => component.name === args.component,
        ) as Component
      ).receipts(args.query);
    case "run":
      return each(
        args.components,
        components,
        (component) => {
          const argv = component.job().args;
          console.error(`${component.name}: running jig ${argv.join(" ")}`);
          return context.run(argv);
        },
        console.error,
      );
  }
}
