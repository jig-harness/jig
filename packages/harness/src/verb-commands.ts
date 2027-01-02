// Scope: the command definitions of the harness's own verbs (`uninstall`,
// `upgrade`, `rollback`, `doctor`, `status`, `receipts`), and the commands listed in help
// that run their own argument reading (`install`, `verify`, `version`, `run`,
// `stdio`, `hub`, `topic`, `decision`, `task`). Kept apart from the verbs' implementations, so help,
// completion and refusals never load them.
import {
  argument,
  choice,
  command,
  constant,
  type InferValue,
  message,
  multiple,
  object,
  option,
  optional,
  or,
  string,
} from "../../../plugin/shared/vendor/optique.mjs";
import { CHANNELS } from "./trust/seen.ts";
import {
  absoluteDirectory,
  releaseNumber,
  requestedToolValue,
} from "./verb-values.ts";

/** The components the lifecycle verbs act on. */
const COMPONENTS = ["gc"] as const;

const component = choice(COMPONENTS, { metavar: "COMPONENT" });
const components = multiple(
  argument(component, {
    description: message`The components to act on; repeat for more. Without any, every component.`,
  }),
);
/** `jig uninstall`. */
export const uninstallCommand = command(
  "uninstall",
  object({
    verb: constant("uninstall"),
    machine: option("--machine", {
      description: message`Remove the scheduled jobs and their entries, the jig command, the Codex hook, and the installed harness with every release.`,
    }),
    confirm: option("--yes", {
      description: message`Make the change the preview shows. Without it, only the preview.`,
    }),
  }),
  {
    brief: message`Remove what install wrote.`,
    description: message`With --machine, previews removing (and with --yes as well, removes) the scheduled jobs and their entries, the jig command, the Codex hook, and the installed harness with every release. It stops while a program still runs from a release.`,
  },
);

/** `jig upgrade`. */
export const upgradeCommand = command(
  "upgrade",
  object({
    verb: constant("upgrade"),
    sequence: optional(
      argument(releaseNumber, {
        description: message`The release to install. Without it, and without --release, the newest one on the channel this machine follows.`,
      }),
    ),
    channel: optional(
      option("--channel", choice(CHANNELS, { metavar: "CHANNEL" }), {
        description: message`The channel to follow from now on, stable or latest.`,
      }),
    ),
    release: optional(
      option("--release", absoluteDirectory, {
        description: message`A folder that somebody carried here, with the release's signed list and its files. Nothing is downloaded then.`,
      }),
    ),
    tools: multiple(
      option("--tool", requestedToolValue, {
        description: message`Replace a recorded tool's plugin root and program, or add one (claude-code=ROOT,PROGRAM). Repeat for more.`,
      }),
    ),
    bun: optional(
      option("--bun", string({ metavar: "PATH" }), {
        description: message`Also write or rewrite the jig command with this Bun, an absolute path outside every checkout.`,
      }),
    ),
    json: option("--json", {
      description: message`Print what became of the harness, each tool and each machine file as JSON, or whether a failure came before the switch or after it; progress goes to standard error.`,
    }),
    keepToolPlugins: option("--no-tool-update", {
      description: message`Leave each agent tool's own copy of the plugin as it is. Without it, each tool is asked to update its copy at the end.`,
    }),
  }),
  {
    brief: message`Download and install a newer signed release.`,
    description: message`Reads the key changes and the withdrawn releases, then downloads the release and checks every file beside the running set. Then it switches from the installed release to its signed successor in one step: jig, its own plugin for work from a hub, and the dispatcher. The installed set must verify first; git, gh, forges and tools come from its record. When the release brings another dispatcher and work waits in the journal of the installed one, nothing changes and what waits is listed. The new set checks itself after the switch, and the earlier one returns when that fails. Then the gc job, the jig command and the Codex hook are refreshed, and each agent tool is asked to update its own copy of the plugin. It reads nothing from standard input.`,
  },
);

/** `jig rollback`. */
export const rollbackCommand = command(
  "rollback",
  object({
    verb: constant("rollback"),
    json: option("--json", {
      description: message`Print what became of the harness and each machine file as JSON, or whether a failure came before the switch or after it.`,
    }),
  }),
  {
    brief: message`Return to the release the last upgrade kept.`,
    description: message`Returns to the set the last upgrade kept on this machine: jig, its own plugin and the dispatcher. Nothing is fetched, and no other command installs a lower release number. Like an upgrade, it changes nothing while work waits for another dispatcher. Each agent tool keeps its own copy of the plugin.`,
  },
);

/** `jig doctor`. */
export const doctorCommand = command(
  "doctor",
  object({
    verb: constant("doctor"),
    components,
    offline: option("--offline", {
      description: message`Open no connection of Jig's own, and ask Claude Code not to; whether a drive's pass reaches the network then could not be tested.`,
    }),
    json: option("--json", {
      description: message`Print the checks as JSON.`,
    }),
  }),
  {
    brief: message`Check the installed harness, its tools and plugins, the jig command, each component and the repository's configuration.`,
    description: message`Checks that the installed harness, its record and its signed manifest verify; the release's own plugin and dispatcher; each recorded agent tool's program, and that the release offers what the copy of the plugin it loads needs; Claude Code's project- and local-scope installs of the plugin; the jig command's Bun and launcher copy; what a drive's pass can reach from here, which only warns and opens one connection to 1.1.1.1:443, sending nothing (--offline leaves it out); each component's machine file, programs and last run; and the repository's configuration fit (offline). Each failure names what fixes it; exits 4 when the installed set is not the tested one, 1 when any other check fails.`,
  },
);

/** `jig status`. */
export const statusCommand = command(
  "status",
  object({
    verb: constant("status"),
    components,
    json: option("--json", {
      description: message`Print the status as JSON.`,
    }),
  }),
  {
    brief: message`Say whether each component's job is installed, its last run and its next.`,
  },
);

/** `jig receipts`. */
export const receiptsCommand = command(
  "receipts",
  object({
    verb: constant("receipts"),
    component: argument(component, {
      description: message`The component whose receipts to read.`,
    }),
    query: optional(
      argument(string({ metavar: "DATE|RUN-ID" }), {
        description: message`List that day's receipts (YYYY-MM-DD), or print the run with that id. Without it, list every receipt.`,
      }),
    ),
  }),
  {
    brief: message`List a component's receipts of earlier runs, or print one.`,
  },
);

/** A command that reads its own arguments: listed in help, never parsed here. */
const listed = (name: string, brief: ReturnType<typeof message>) =>
  command(name, constant({ verb: name }), { brief });

/** The commands that read their own arguments. */
export const listedCommands = {
  install: listed(
    "install",
    message`Install a signed release folder: --release DIRECTORY --trust-key FILE --git PATH [--gh PATH] [--tool ID=ROOT,PROGRAM]... [--forge HOST=API]... [--dependencies NAME]... [--bun PATH].`,
  ),
  verify: listed(
    "verify",
    message`Check the installed set again; --managed also checks that managed work may start.`,
  ),
  version: listed(
    "version",
    message`Print the harness's version and source commit, as jig --version does.`,
  ),
  run: listed(
    "run",
    message`Run a skill on work no hub manages: [--tool ID] do-item|drive-pr|followup [arguments], or --request with one JSON request on standard input.`,
  ),
  skill: listed(
    "skill",
    message`Run one script of a skill: [--cwd DIRECTORY] SKILL SCRIPT [arguments].`,
  ),
  stdio: listed(
    "stdio",
    message`Speak the hosted hub's worker protocol on standard input and output.`,
  ),
  hub: listed(
    "hub",
    message`Read and control managed work through the private viewer origin.`,
  ),
  topic: listed(
    "topic",
    message`Keep the topic of a session in the Hub: its brief, its history, its questions and its tasks.`,
  ),
  decision: listed(
    "decision",
    message`Ask a topic's owner one to five questions.`,
  ),
  task: listed(
    "task",
    message`Hand a topic's owner a task that ends on their word.`,
  ),
} as const;

/** The verbs, in the order help lists them. */
export const verbCommands = () =>
  or(
    listedCommands.install,
    uninstallCommand,
    upgradeCommand,
    rollbackCommand,
    listedCommands.verify,
    listedCommands.version,
    doctorCommand,
    statusCommand,
    receiptsCommand,
    listedCommands.run,
    listedCommands.skill,
  );

export type VerbArguments = InferValue<
  | typeof uninstallCommand
  | typeof upgradeCommand
  | typeof rollbackCommand
  | typeof doctorCommand
  | typeof statusCommand
  | typeof receiptsCommand
>;
