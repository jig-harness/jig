// Scope: the `jig` command line as a person types it: help, completion, an
// unknown command or option, and the verbs that manage the installation
// (`uninstall`, `upgrade`, `rollback`, `doctor`, `status`, `receipts`). The commands that
// read their own arguments (`install`, `verify`, `version`, `run`, `skill`, `stdio`,
// `hub`, `topic`, `decision`, `task`, `gc`, `budget`) run without this frame; the frame still lists them.
import { MANAGED_MARK } from "./agent-env.ts";
import { ended, runFrame, USAGE_EXIT } from "./command-frame.ts";
import type { InstallPlace } from "./install.ts";
import type { Place } from "./installed.ts";
import { exitCodeOf, guidance, refuse } from "./refusal.ts";
import type { VerbArguments } from "./verb-commands.ts";

/** The verbs this frame runs. */
const VERBS = [
  "uninstall",
  "upgrade",
  "rollback",
  "doctor",
  "status",
  "receipts",
];

/** What the verbs need to know about this machine. */
export interface JigPlace {
  readonly at: Place;
  readonly install: InstallPlace;
}

/** The parser for `argv`: the verbs alone when one is named, every command otherwise, so a refusal lists the commands that apply. */
async function parserFor(argv: readonly string[]) {
  const target = argv[0] === "help" ? argv[1] : argv[0];
  const [{ or, map }, commands] = await Promise.all([
    import("../../../plugin/shared/vendor/optique.mjs"),
    import("./verb-commands.ts"),
  ]);
  if (target !== undefined && VERBS.includes(target))
    return commands.verbCommands();
  const [{ gcCommand }, { budgetCommand }] = await Promise.all([
    import("./gc/command.ts"),
    import("./budget/command.ts"),
  ]);
  const own = <A>(definition: A) =>
    map(definition as never, () => ({ verb: "listed" }));
  const { listedCommands: l } = commands;
  return or(
    l.install,
    commands.uninstallCommand,
    or(commands.upgradeCommand, commands.rollbackCommand),
    l.verify,
    l.version,
    commands.doctorCommand,
    commands.statusCommand,
    commands.receiptsCommand,
    l.run,
    l.skill,
    own(gcCommand),
    l.hub,
    // One entry, since the types of `or` end at fifteen.
    or(l.topic, l.decision, l.task),
    l.stdio,
    own(budgetCommand),
  );
}

async function verbStatus(json: boolean): Promise<number> {
  const { gcStatus } = await import("./gc/status.ts");
  const { formatStatus } = await import("./gc/scheduler/job-status.ts");
  const status = await gcStatus();
  const {
    reason: _reason,
    failing: _failing,
    ...lastRun
  } = status.lastRun ?? {};
  console.log(
    json
      ? JSON.stringify(
          [{ ...status, lastRun: status.lastRun === null ? null : lastRun }],
          null,
          2,
        )
      : formatStatus(status),
  );
  // An unreadable scheduler is not an absent job: report it, then fail.
  return status.error === undefined ? 0 : 1;
}

/** The refusal a managed worker gets for a verb that changes the machine, or null. */
function managedRefusal(verb: string): number | null {
  if (
    process.env[MANAGED_MARK] === undefined ||
    !["uninstall", "upgrade", "rollback"].includes(verb)
  )
    return null;
  process.stderr.write(
    guidance(refuse("effect-forbidden", `a managed worker runs no ${verb}`)),
  );
  return exitCodeOf("effect-forbidden");
}

async function runVerb(verb: VerbArguments, where: JigPlace): Promise<number> {
  const refused = managedRefusal(verb.verb);
  if (refused !== null) return refused;
  switch (verb.verb) {
    case "doctor": {
      const { doctorMain } = await import("./doctor.ts");
      return doctorMain(verb, where.at);
    }
    case "status":
      return verbStatus(verb.json);
    case "receipts": {
      const { showReceipts } = await import("./gc/cli.ts");
      return showReceipts(verb.query);
    }
    case "uninstall": {
      const { uninstallMain } = await import("./uninstall.ts");
      return uninstallMain(verb, where.install.home);
    }
    case "upgrade": {
      const { upgradeMain } = await import("./upgrade.ts");
      return upgradeMain(verb, where.at, where.install);
    }
    case "rollback": {
      const { rollbackMain } = await import("./rollback.ts");
      return rollbackMain(verb, where.at, where.install);
    }
  }
}

/** Parses and runs a command line the frame owns: help and completion, a refusal, or one verb. */
export async function runJig(
  argv: readonly string[],
  where: JigPlace,
): Promise<number> {
  try {
    const parsed = (await runFrame(await parserFor(argv), argv)) as {
      verb: string;
    };
    // A command that reads its own arguments never reaches the frame's result.
    return VERBS.includes(parsed.verb)
      ? await runVerb(parsed as VerbArguments, where)
      : USAGE_EXIT;
  } catch (error) {
    return ended(error);
  }
}
