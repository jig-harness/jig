#!/usr/bin/env bun
/**
 * Installed command entry point: bun <plugin>/jig.ts <command> …, and what
 * the `jig` command on `PATH` runs.
 *
 * It registers the components, resource collection (`gc/component.ts`),
 * the dispatcher (`dispatch/component.ts`) and the hub (`hub/component.ts`):
 * each defines its own command beside its code, and the lifecycle verbs
 * (`runtime/verbs.ts`: install, uninstall, upgrade, doctor, status, receipts,
 * run) act on them through one interface. Beside them it registers the
 * commands that run and exit with nothing to install, `jig ask`
 * (`ask/component.ts`), `jig send` (`send/component.ts`), `jig budget`
 * (`budget/component.ts`) and `jig worker` (`worker/component.ts`).
 *
 * Command parsers (`command.ts` / `runtime/verb-commands.ts`) and component
 * implementations (`component.ts`) are loaded lazily by top-level subcommand
 * so single-command runs, `--help`, `completion`, `dispatch run` and withheld
 * `upgrade --scheduled` ticks never load unrelated component code.
 */
import { fileURLToPath } from "node:url";
import type { CommandComponent, Component } from "./runtime/component.ts";
import type { VerbArguments } from "./runtime/verb-commands.ts";
import { ExitError, runMain } from "./shared/cli.ts";
import type { Parser } from "./shared/vendor/optique.mjs";

/** The lifecycle components, in the order the verbs act on them. */
const LIFECYCLE_COMPONENTS = ["gc", "dispatch", "hub"] as const;
type LifecycleComponentName = (typeof LIFECYCLE_COMPONENTS)[number];

/** Every command beside the verbs: the components', then the ones the verbs never act on. */
const COMMAND_NAMES = [
  ...LIFECYCLE_COMPONENTS,
  "ask",
  "send",
  "budget",
  "worker",
] as const;
type CommandName = (typeof COMMAND_NAMES)[number];

const VERB_NAMES = [
  "install",
  "uninstall",
  "upgrade",
  "doctor",
  "status",
  "receipts",
  "run",
] as const;

type AnyCommandParser = Parser<"sync", unknown, unknown>;

const isCommandName = (word: string | undefined): word is CommandName =>
  word !== undefined && (COMMAND_NAMES as readonly string[]).includes(word);

const isVerbName = (word: string | undefined): boolean =>
  word !== undefined && (VERB_NAMES as readonly string[]).includes(word);

/** Pure Optique command definition for `name`, free of its runtime handlers. */
async function loadCommandParser(name: CommandName): Promise<AnyCommandParser> {
  switch (name) {
    case "gc":
      return (await import("./gc/command.ts")).gcCommand;
    case "dispatch":
      return (await import("./dispatch/command.ts")).dispatchCommand;
    case "hub":
      return (await import("./hub/command.ts")).hubCommand;
    case "ask":
      return (await import("./ask/command.ts")).askCommand;
    case "send":
      return (await import("./send/command.ts")).sendCommand;
    case "budget":
      return (await import("./budget/command.ts")).budgetCommand;
    case "worker":
      return (await import("./worker/command.ts")).workerCommand;
  }
}

async function loadLifecycleComponent(
  name: LifecycleComponentName,
): Promise<Component> {
  switch (name) {
    case "gc":
      return (await import("./gc/component.ts")).gcComponent as Component;
    case "dispatch":
      return (await import("./dispatch/component.ts"))
        .dispatchComponent as Component;
    case "hub":
      return (await import("./hub/component.ts")).hubComponent as Component;
  }
}

async function loadCommandComponent(
  name: CommandName,
): Promise<CommandComponent> {
  switch (name) {
    case "gc":
    case "dispatch":
    case "hub":
      return loadLifecycleComponent(name);
    case "ask":
      return (await import("./ask/component.ts"))
        .askComponent as CommandComponent;
    case "send":
      return (await import("./send/component.ts"))
        .sendComponent as CommandComponent;
    case "budget":
      return (await import("./budget/component.ts"))
        .budgetComponent as CommandComponent;
    case "worker":
      return (await import("./worker/component.ts"))
        .workerComponent as CommandComponent;
  }
}

function loadLifecycleComponents(
  names: readonly string[] = LIFECYCLE_COMPONENTS,
): Promise<Component[]> {
  const ordered = LIFECYCLE_COMPONENTS.filter((name) => names.includes(name));
  return Promise.all(ordered.map(loadLifecycleComponent));
}

export type ParsedCommand =
  | VerbArguments
  | { component: CommandName; args: unknown };

/** Runs Optique's `runParser` with Jig's shared top-level help, completion and exit handling. */
async function runOptique<T>(
  parser: Parser<"sync", T, unknown>,
  argv: readonly string[],
): Promise<T> {
  const [{ message, runParser }, { USAGE_EXIT }] = await Promise.all([
    import("./shared/vendor/optique.mjs"),
    import("./shared/command-line.ts"),
  ]);
  return runParser(parser, "jig", argv, {
    brief: message`Jig's machine-level tools: resource collection and the dispatcher, the commands that install, upgrade, check, remove, report on and run them, asking a station of the line where it stands, telling it what to do, and running isolated one-shot worker briefs.`,
    showChoices: true,
    help: {
      command: true,
      option: true,
      onShow: (code: number): never => {
        throw new ExitError(code);
      },
    },
    completion: {
      command: true,
      onShow: (code: number): never => {
        throw new ExitError(code);
      },
    },
    onError: (): never => {
      throw new ExitError(USAGE_EXIT);
    },
  });
}

/** Single-command parser when `argv` already names one command or verb; full parser otherwise. */
async function parserFor(
  argv: readonly string[],
): Promise<Parser<"sync", ParsedCommand, unknown>> {
  const target = argv[0] === "help" ? argv[1] : argv[0];
  if (isVerbName(target)) {
    const { verbCommands } = await import("./runtime/verb-commands.ts");
    return verbCommands(LIFECYCLE_COMPONENTS);
  }
  if (isCommandName(target)) {
    const [{ map, or }, commandParser] = await Promise.all([
      import("./shared/vendor/optique.mjs"),
      loadCommandParser(target),
    ]);
    // Wrapping in `or(...)` keeps Optique's multi-command error wording identical to the full parser.
    return or(map(commandParser, (args) => ({ component: target, args })));
  }
  const [{ map, or }, { verbCommands }, ...commandParsers] = await Promise.all([
    import("./shared/vendor/optique.mjs"),
    import("./runtime/verb-commands.ts"),
    ...COMMAND_NAMES.map(loadCommandParser),
  ]);
  const verbs = verbCommands(LIFECYCLE_COMPONENTS);
  const mapped = COMMAND_NAMES.map((name, index) =>
    map(commandParsers[index] as AnyCommandParser, (args) => ({
      component: name,
      args,
    })),
  );
  return or(verbs, ...mapped) as Parser<"sync", ParsedCommand, unknown>;
}

/**
 * The parsed command line. Help and completion scripts go to standard
 * output, a refused command line's error and usage to standard error, and
 * each ends the run with its exit code (0, or 2 for a refusal).
 */
export async function parseCommandLine(
  argv: readonly string[],
): Promise<ParsedCommand> {
  return runOptique(await parserFor(argv), argv);
}

/** Re-parses a command line strictly when its component asks for it. */
async function enforceStrict(
  parsed: ParsedCommand,
  argv: readonly string[],
): Promise<void> {
  if ("verb" in parsed) return;
  const component = (await loadCommandComponent(parsed.component)) as Component;
  if (!component.strictArguments) return;
  const strict = component.strictArguments(parsed.args, argv);
  if (strict === null) return;
  const strictCommand = component.strictCommand;
  if (!strictCommand) return;
  await runOptique(
    typeof strictCommand === "function" ? strictCommand() : strictCommand,
    strict,
  );
}

/** A command line's exit carries its message to standard error; anything else reaches `runMain`. */
function reportExit(error: unknown): void {
  if (error instanceof ExitError) console.error(error.message);
}

/** Loads only the lifecycle components `parsed` acts on (`upgrade --scheduled` loads lazily inside its attempt). */
async function componentsForVerb(parsed: VerbArguments): Promise<{
  components: Component[];
  loadComponents?: () => Promise<Component[]>;
}> {
  if (parsed.verb === "upgrade" && parsed.scheduled)
    return { components: [], loadComponents: () => loadLifecycleComponents() };
  if (parsed.verb === "receipts")
    return {
      components: [
        await loadLifecycleComponent(
          parsed.component as LifecycleComponentName,
        ),
      ],
    };
  if (
    (parsed.verb === "status" || parsed.verb === "run") &&
    parsed.components.length > 0
  )
    return { components: await loadLifecycleComponents(parsed.components) };
  return { components: await loadLifecycleComponents() };
}

/** Runs a parsed command line: a lifecycle verb, or a component's own command. */
async function execute(parsed: ParsedCommand, script: string): Promise<number> {
  if ("verb" in parsed) {
    const [{ runVerb }, loaded] = await Promise.all([
      import("./runtime/verbs.ts"),
      componentsForVerb(parsed),
    ]);
    return runVerb(parsed, {
      ...loaded,
      script,
      run: async (argv) => execute(await parseCommandLine(argv), script),
    });
  }
  const [{ withCaller }, command] = await Promise.all([
    import("./shared/outbound/ledger.ts"),
    loadCommandComponent(parsed.component),
  ]);
  return withCaller(`skill:${parsed.component}`, () =>
    command.main(parsed.args, script),
  );
}

export async function main(argv: string[]): Promise<number> {
  const script = fileURLToPath(import.meta.url);
  // The wrapper a dispatched pass's terminal runs (dispatch/run.ts), its
  // arguments passed on as they are.
  if (argv[0] === "dispatch" && argv[1] === "run")
    try {
      const { runMain: dispatchRun } = await import("./dispatch/run.ts");
      return await dispatchRun(argv.slice(2));
    } catch (error) {
      reportExit(error);
      throw error;
    }
  const parsed = await parseCommandLine(argv);
  await enforceStrict(parsed, argv);
  try {
    return await execute(parsed, script);
  } catch (error) {
    reportExit(error);
    throw error;
  }
}
if (import.meta.main) runMain("jig", () => main(process.argv.slice(2)));
