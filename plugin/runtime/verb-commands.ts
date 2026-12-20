/**
 * Optique command definitions for the lifecycle verbs (`install`, `uninstall`,
 * `upgrade`, `doctor`, `status`, `receipts`, `run`). Kept free of the verbs'
 * runtime implementations so `jig --help`, `<verb> --help`, `completion` and
 * `jig upgrade --scheduled` parse without loading heavy lifecycle modules.
 */
import {
  choice,
  command,
  constant,
  flag,
  type InferValue,
  map,
  message,
  object,
  option,
  optional,
  or,
  string,
} from "../shared/vendor/optique.mjs";
import { CHANNELS } from "./harness-source.ts";
import type { Harness } from "./harness.ts";

/** The harness selected by one of its command-line flags. */
const harnessFor = <T extends Harness>(flag: `--${T}`): T => flag.slice(2) as T;

/** `jig upgrade`'s command: which harnesses, what a fresh install follows, and the refresh alone. */
function upgradeCommand() {
  return command(
    "upgrade",
    object({
      verb: constant("upgrade"),
      harness: optional(
        or(
          map(
            flag("--claude", {
              description: message`Only Claude Code, which must be on PATH.`,
            }),
            () => harnessFor("--claude"),
          ),
          map(
            flag("--codex", {
              description: message`Only Codex, which must be on PATH.`,
            }),
            () => harnessFor("--codex"),
          ),
        ),
      ),
      channel: optional(
        option("--channel", choice(CHANNELS, { metavar: "CHANNEL" }), {
          description: message`The release channel a harness that lacks the plugin installs from. A harness registered at another channel is refused, with the command that removes its registration.`,
        }),
      ),
      source: optional(
        option("--source", string({ metavar: "MARKETPLACE" }), {
          description: message`The marketplace a harness that lacks the plugin installs from, instead of $JIG_MARKETPLACE or Jig's repository. A harness registered elsewhere is refused.`,
        }),
      ),
      jobsOnly: option("--jobs-only", {
        description: message`Only refresh the jig command from this plugin copy, leaving the plugin as it is.`,
      }),
      json: option("--json", {
        description: message`Print what became of each harness and the command as JSON; progress goes to standard error.`,
      }),
      scheduled: option("--scheduled", {
        description: message`What the launcher runs before each job: at most once per upgrade.every, on the channel each harness follows, skipping a pinned harness and a plugin loaded in place; prints one line of JSON.`,
      }),
      claudeProgram: optional(
        option("--claude-program", string({ metavar: "PATH" }), {
          description: message`With --scheduled: the claude the job recorded, in place of the one on PATH.`,
        }),
      ),
      codexProgram: optional(
        option("--codex-program", string({ metavar: "PATH" }), {
          description: message`With --scheduled: the codex the job recorded, in place of the one on PATH.`,
        }),
      ),
    }),
    {
      brief: message`Update the plugin in each agent harness, then refresh the jig command.`,
      description: message`Updates the plugin in Claude Code and Codex, whichever is on PATH, to the newest release of the channel each follows, and installs it where it is missing (following stable unless --channel says otherwise). Then the installed plugin copy refreshes the jig command's launcher copy and script, so a launcher change in the new release reaches it; what the install recorded (programs) stays. Every command that changes state is printed before it runs.`,
    },
  );
}

/** The verbs' commands. */
export function verbCommands() {
  const confirm = option("--yes", {
    description: message`Make the change the preview shows. Without it, only the preview.`,
  });
  return or(
    command(
      "install",
      object({
        verb: constant("install"),
        noUpgrade: option("--no-upgrade", {
          description: message`Opt this machine out of the timers' upgrades: writes upgrade.enabled: false to the user file (~/.jig/jig.yaml).`,
        }),
        confirm,
      }),
      {
        brief: message`Install the jig command on PATH.`,
        description: message`Previews, and with --yes writes, the jig command (~/.local/bin/jig), which runs the installed plugin copy, so a plugin update reaches it.`,
      },
    ),
    command(
      "uninstall",
      object({
        verb: constant("uninstall"),
        machine: option("--machine", {
          description: message`Remove the jig command and the Codex hook.`,
        }),
        confirm,
      }),
      {
        brief: message`Remove what install wrote.`,
        description: message`Previews, and with --yes and --machine removes, the jig command and the Codex hook.`,
      },
    ),
    upgradeCommand(),
    command(
      "doctor",
      object({
        verb: constant("doctor"),
        json: option("--json", {
          description: message`Print the checks as JSON.`,
        }),
      }),
      {
        brief: message`Check the machine, the plugin and the repository's configuration.`,
        description: message`Checks Bun's version, that claude and codex resolve outside every git checkout, the plugin in each harness and the channel it follows, Claude Code's project- and local-scope installs of it (Claude Code loads the user-scope copy where both exist; one older than that copy, or whose directory is gone, fails), the jig command's launcher copy, and the repository's configuration fit (offline). Each failure names the command that fixes it; exits 1 when any check fails.`,
      },
    ),
  );
}

export type VerbArguments = InferValue<ReturnType<typeof verbCommands>>;
