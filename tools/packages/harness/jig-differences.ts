// Scope: every way the `jig` command line, as the standalone harness runs it,
// differs from the last captured release (the frozen plugin's `jig`), each with
// its reason. A parity test applies this table to what the release printed and
// requires the harness to print the result exactly, so a difference that is
// not declared here fails, and so does a declared one that no longer applies.

/** One change to the text the captured release printed. */
export type Edit =
  /** Every occurrence of the first text becomes the second. */
  | { readonly text: readonly [from: string, to: string] }
  /** Every line that starts with the first text becomes the second (several lines when it holds line breaks), or goes when it is null. */
  | { readonly line: readonly [startsWith: string, to: string | null] };

export interface Difference {
  readonly edit: Edit;
  readonly reason: string;
}

const RETIRED_COMPONENT =
  "the dispatcher, the hub's component commands, `ask`, `send` and `worker` are not the harness's";
const RUN =
  "`jig run` no longer runs a component, which `jig gc --scheduled` does: the name starts a skill on work no hub manages, and reads its own arguments";
const OWN_ARGUMENTS =
  "install reads its own arguments, so help names it without them";
const LIFECYCLE =
  "the verbs act on the installed harness: its signed release, its record and its machine files, not a plugin's marketplace channel";

export const JIG_DIFFERENCES: readonly Difference[] = [
  {
    edit: {
      text: [
        "Jig's machine-level tools: resource collection and the dispatcher, the commands that install, upgrade, check, remove, report on and run them, asking a station of the line where it stands, telling it what to do, and running isolated one-shot worker briefs.",
        "Jig's machine-level tools: the commands that install, upgrade, check, remove and report on the installed harness, resource collection, and the provider budget report.",
      ],
    },
    reason: RETIRED_COMPONENT,
  },
  {
    edit: { line: ["Usage: jig install ", "Usage: jig install"] },
    reason: OWN_ARGUMENTS,
  },
  {
    edit: {
      line: ["       jig --help", "       jig --help\n       jig --version"],
    },
    reason:
      "`--version` is an option of the root command, so its usage lists it beside `--help`",
  },
  {
    edit: { line: ["       jig install ", "       jig install"] },
    reason: OWN_ARGUMENTS,
  },
  {
    edit: {
      line: [
        "       jig uninstall ",
        "       jig uninstall [--machine] [--yes]",
      ],
    },
    reason:
      "uninstall takes no component or repository: it removes the gc job, the command and the hook of this machine",
  },
  {
    edit: {
      line: [
        "       jig upgrade ",
        "       jig upgrade --release FOLDER [--tool ID=ROOT,PROGRAM...] [--bun PATH] [--json]\n       jig verify\n       jig version",
      ],
    },
    reason: `${LIFECYCLE}; verify and version are the harness's own commands, listed beside the verbs`,
  },
  {
    edit: {
      line: [
        "       jig hub ",
        "       jig hub\n       jig topic\n       jig decision\n       jig task\n       jig stdio",
      ],
    },
    reason:
      "the hub's viewer commands, the topic commands and the worker protocol are the harness's own, which read their arguments themselves",
  },
  {
    edit: { line: ["       jig run ", "       jig run\n       jig skill"] },
    reason: RUN,
  },
  ...["dispatch", "ask", "send", "worker"].map(
    (name): Difference => ({
      edit: { line: [`       jig ${name} `, null] },
      reason: RETIRED_COMPONENT,
    }),
  ),
  {
    edit: {
      line: [
        "  install ",
        "  install                     Install a signed release folder: --release DIRECTORY --trust-key FILE --git PATH [--gh PATH] [--tool ID=ROOT,PROGRAM]... [--forge HOST=API]... [--dependencies NAME]... [--bun PATH].",
      ],
    },
    reason: OWN_ARGUMENTS,
  },
  {
    edit: {
      line: [
        "  upgrade ",
        "  upgrade                     Install the signed successor of the installed release.\n  verify                      Check the installed set again; --managed also checks that managed work may start.\n  version                     Print the harness's version.",
      ],
    },
    reason: `${LIFECYCLE}; verify and version are the harness's own commands, listed beside the verbs`,
  },
  {
    edit: {
      line: [
        "  hub ",
        "  hub                         Read and control managed work through the private viewer origin.\n  topic                       Keep the topic of a session in the Hub: its brief, its history, its questions and its tasks.\n  decision                    Ask a topic's owner one to five questions.\n  task                        Hand a topic's owner a task that ends on their word.\n  stdio                       Speak the hosted hub's worker protocol on standard input and output.",
      ],
    },
    reason:
      "the hub's viewer commands, the topic commands and the worker protocol are the harness's own, which read their arguments themselves",
  },
  {
    edit: {
      line: [
        "  run ",
        "  run                         Run a skill on work no hub manages: [--tool ID] do-item|drive-pr|followup [arguments], or --request with one JSON request on standard input.\n  skill                       Run one script of a skill: [--cwd DIRECTORY] SKILL SCRIPT [arguments].",
      ],
    },
    reason: RUN,
  },
  ...["dispatch", "ask", "send", "worker"].map(
    (name): Difference => ({
      edit: { line: [`  ${name} `, null] },
      reason: RETIRED_COMPONENT,
    }),
  ),
  {
    edit: { text: ["(choices: gc, dispatch, hub)", "(choices: gc)"] },
    reason: "gc is the one component the verbs act on",
  },
  {
    edit: {
      text: [
        "Check the machine, the plugin, each component and the repository's configuration.",
        "Check the installed harness, its tools and plugins, the jig command, each component and the repository's configuration.",
      ],
    },
    reason: "doctor checks the installed set, not a plugin channel",
  },
  {
    edit: {
      text: [
        "Checks Bun's version, that claude and codex resolve outside every git checkout, the plugin in each harness and the channel it follows, Claude Code's project- and local-scope installs of it (Claude Code loads the user-scope copy where both exist; one older than that copy, or whose directory is gone, fails), the jig command's launcher copy, each component's machine file, launcher copy, programs and last run, and the repository's configuration fit (offline). Each failure names the command that fixes it; exits 1 when any check fails.",
        "Checks that the installed harness, its record and its signed manifest verify; each recorded agent tool's program, its plugin tree, and that the tool loads that very copy; Claude Code's project- and local-scope installs of the plugin; the jig command's Bun and launcher copy; what a drive's pass can reach from here, which only warns and opens one connection to 1.1.1.1:443, sending nothing (--offline leaves it out); each component's machine file, programs and last run; and the repository's configuration fit (offline). Each failure names what fixes it; exits 4 when the installed set is not the tested one, 1 when any other check fails.",
      ],
    },
    reason:
      "doctor checks the installed harness, each recorded tool's program and plugin, the jig command and gc; it answers 4 when the installed set is not the tested one; the plugin channel checks, the path checks and the scheduled-upgrade check are retired",
  },
  {
    edit: {
      text: ["jig doctor [--json]", "jig doctor [--offline] [--json]"],
    },
    reason:
      "doctor asks the network with one connection, which `--offline` leaves out",
  },
  {
    edit: {
      line: [
        "  --help ",
        "  --help                      Show help information.\n  --version                   Show version information.",
      ],
    },
    reason:
      "`--version` is an option of the root command, listed beside `--help`",
  },
  {
    edit: {
      line: [
        "  --json                      Print the checks as JSON.",
        "  --offline                   Open no connection of Jig's own, and ask Claude Code not to; whether a drive's pass reaches the network then could not be tested.\n  --json                      Print the checks as JSON.",
      ],
    },
    reason:
      "doctor asks the network with one connection, which `--offline` leaves out",
  },
  {
    edit: {
      text: [
        "Update the plugin in each agent harness, then refresh the installed jobs.",
        "Install the signed successor of the installed release.",
      ],
    },
    reason: LIFECYCLE,
  },
  {
    edit: {
      line: [
        "Usage: jig upgrade ",
        "Usage: jig upgrade --release FOLDER [--tool ID=ROOT,PROGRAM...] [--bun PATH] [--json]",
      ],
    },
    reason: LIFECYCLE,
  },
  {
    edit: {
      text: [
        "Updates the plugin in Claude Code and Codex, whichever is on PATH, to the newest release of the channel each follows, and installs it where it is missing (following stable unless --channel says otherwise). Then the installed plugin copy refreshes each installed job's launcher copy and job, and the jig command, so a launcher change in the new release reaches them; what the install recorded (environment, schedule, programs) stays. Every command that changes state is printed before it runs.",
        "Installs the signed successor release folder over the installed one. The installed set must verify first; the signing key, git, gh, forges and tools come from its record. Every plugin tree must be the one the successor's manifest tests, or nothing changes and the exit is 4. Then the gc job, the jig command and the Codex hook are refreshed.",
      ],
    },
    reason: `${LIFECYCLE}: a marketplace channel never carries the tested plugin digest, so an upgrade takes the successor release folder and the recorded key; it updates no plugin, so Claude Code's project- and local-scope installs are no longer refreshed or removed either: doctor names each stale one`,
  },
  {
    edit: {
      line: [
        "  --claude ",
        "  --release FOLDER            The successor release folder: its signed manifest and its program.\n  --tool ID=ROOT,PROGRAM      Replace a recorded tool's plugin root and program, or add one (claude-code=ROOT,PROGRAM). Repeat for more.\n  --bun PATH                  Also write or rewrite the jig command with this Bun, an absolute path outside every checkout.",
      ],
    },
    reason: LIFECYCLE,
  },
  ...[
    "--codex",
    "--channel",
    "--source",
    "--jobs-only",
    "--scheduled",
    "--claude-program",
    "--codex-program",
  ].map(
    (name): Difference => ({
      edit: { line: [`  ${name} `, null] },
      reason:
        name === "--jobs-only"
          ? "every install and upgrade refreshes the machine files"
          : name.endsWith("program") || name === "--scheduled"
            ? "scheduled upgrades stop at cutover and resume only through the signed successor sequence"
            : "a marketplace channel never carries the tested plugin digest, and a channel update cannot name the manifest's pair",
    }),
  ),
  {
    edit: {
      text: [
        "Print what became of each harness and job as JSON; progress goes to standard error.",
        "Print what became of the harness, each tool and each machine file as JSON; progress goes to standard error.",
      ],
    },
    reason: LIFECYCLE,
  },
  {
    edit: {
      text: [
        "Usage: jig --help\n       jig install\n       jig uninstall [--machine] [--yes]\n       jig upgrade --release FOLDER [--tool ID=ROOT,PROGRAM...] [--bun PATH] [--json]\n       jig verify\n       jig version\n       jig doctor [--offline] [--json] [COMPONENT...]\n       jig status [--json] [COMPONENT...]\n       jig receipts COMPONENT [DATE|RUN-ID]\n       jig run\n       jig skill\n       jig gc ",
        "Usage: jig --help\n       jig --version\n       jig install\n       jig uninstall [--machine] [--yes]\n       jig upgrade --release FOLDER [--tool ID=ROOT,PROGRAM...] [--bun PATH] [--json]\n       jig verify\n       jig version\n       jig doctor [--offline] [--json] [COMPONENT...]\n       jig status [--json] [COMPONENT...]\n       jig receipts COMPONENT [DATE|RUN-ID]\n       jig run\n       jig skill\n       jig gc ",
      ],
    },
    reason:
      "`--version` is an option of the root command, so a root refusal's usage lists it beside `--help`",
  },
];

/**
 * The commands whose own help has nothing of the release's left: the text the
 * harness prints instead, and why. `jig install` scheduled the components'
 * timers; it now installs a signed release.
 */
export const REPLACED_HELP: Readonly<
  Record<
    string,
    {
      readonly help: string;
      readonly refusal: { readonly stdout: string; readonly stderr: string };
      readonly reason: string;
    }
  >
> = {
  install: {
    help: "Install a signed release folder: --release DIRECTORY --trust-key FILE --git PATH [--gh PATH] [--tool ID=ROOT,PROGRAM]... [--forge HOST=API]... [--dependencies NAME]... [--bun PATH].\nUsage: jig install\n\n",
    refusal: {
      stdout: "",
      stderr:
        "jig: invalid-request: Unknown option '--hub-parity-unknown-argument'; usage: jig install --release <directory> --trust-key <file> --git <absolute path> [--gh <absolute path>] [--tool <id>=<plugin root>,<program>]... [--forge <host>=<api base>]... [--dependencies <directory name>]... [--bun <absolute path>]\n",
    },
    reason:
      "install records the signed harness and the tested plugin copies; `jig gc install` schedules collection, `--bun` writes the command, and `--repo`, `--no-upgrade`, `--env`, `--yes` and the component operands are retired",
  },
  uninstall: {
    help: "Remove what install wrote.\nUsage: jig uninstall [--machine] [--yes]\n\nWith --machine, previews removing (and with --yes as well, removes) the gc job and its entries, the jig command with its launcher copies, and the Codex hook. The installed harness folder stays.\n\n  --machine                   Remove the gc job and its entries, the jig command with its launcher copies, and the Codex hook.\n  --yes                       Make the change the preview shows. Without it, only the preview.\n\n",
    refusal: {
      stdout: "",
      stderr:
        "Usage: jig --help\n       jig install\n       jig uninstall [--machine] [--yes]\n       jig upgrade --release FOLDER [--tool ID=ROOT,PROGRAM...] [--bun PATH] [--json]\n       jig verify\n       jig version\n       jig doctor [--offline] [--json] [COMPONENT...]\n       jig status [--json] [COMPONENT...]\n       jig receipts COMPONENT [DATE|RUN-ID]\n       jig run\n       jig skill\n       jig completion [--help] [SHELL] [ARG...]\n       jig help [COMMAND...]\nError: Unexpected option or subcommand: `--hub-parity-unknown-argument`.\n",
    },
    reason:
      "uninstall acts on the machine only; `jig gc install --uninstall --repo PATH --yes` removes one repository from collection",
  },
};

/** The captured text as the harness prints it: each declared edit applied; the edits that applied are counted in `used`. */
export function declared(
  text: string,
  used: Set<Difference> = new Set(),
): string {
  let out = text;
  for (const difference of JIG_DIFFERENCES) {
    const { edit } = difference;
    if ("text" in edit) {
      const [from, to] = edit.text;
      if (out.includes(from)) used.add(difference);
      out = out.split(from).join(to);
    } else {
      const [prefix, to] = edit.line;
      const lines = out.split("\n");
      if (lines.some((line) => line.startsWith(prefix))) used.add(difference);
      out = lines
        .flatMap((line) =>
          line.startsWith(prefix) ? (to === null ? [] : [to]) : [line],
        )
        .join("\n");
    }
  }
  return out;
}
