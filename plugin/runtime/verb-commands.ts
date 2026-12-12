/**
 * Optique command definitions for the lifecycle verbs (`install`, `uninstall`,
 * `upgrade`, `doctor`, `status`, `receipts`, `run`). Kept free of the verbs'
 * runtime implementations so `jig --help`, `<verb> --help`, `completion` and
 * `jig upgrade --scheduled` parse without loading heavy lifecycle modules.
 */
import { pathValue } from "../shared/command-line.ts";
import {
  argument,
  choice,
  command,
  constant,
  flag,
  type InferValue,
  map,
  message,
  multiple,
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
        description: message`Only refresh the installed jobs and the jig command from this plugin copy, leaving the plugin as it is.`,
      }),
      json: option("--json", {
        description: message`Print what became of each harness and job as JSON; progress goes to standard error.`,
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
      brief: message`Update the plugin in each agent harness, then refresh the installed jobs.`,
      description: message`Updates the plugin in Claude Code and Codex, whichever is on PATH, to the newest release of the channel each follows, and installs it where it is missing (following stable unless --channel says otherwise). Then the installed plugin copy refreshes each installed job's launcher copy and job, and the jig command, so a launcher change in the new release reaches them; what the install recorded (environment, schedule, programs) stays. Every command that changes state is printed before it runs.`,
    },
  );
}

/** The verbs' commands, for the components named `names`. */
export function verbCommands(names: readonly string[]) {
  const component = choice(names, { metavar: "COMPONENT" });
  const components = multiple(
    argument(component, {
      description: message`The components to act on; repeat for more. Without any, every component.`,
    }),
  );
  const repository = optional(
    option("--repo", pathValue, {
      description: message`The repository resource collection registers or removes, and whose missing dispatch labels the dispatcher's install creates. Without it, the current checkout for resource collection, and no labels.`,
    }),
  );
  const confirm = option("--yes", {
    description: message`Make the change the preview shows. Without it, only the preview.`,
  });
  return or(
    command(
      "install",
      object({
        verb: constant("install"),
        components,
        repository,
        noUpgrade: option("--no-upgrade", {
          description: message`Opt this machine out of the timers' upgrades: writes upgrade.enabled: false to the user file (~/.jig/jig.yaml).`,
        }),
        env: multiple(
          option("--env", string({ metavar: "NAME" }), {
            description: message`With dispatch named alone, on macOS: write this variable's value from this shell into the dispatcher's launchd jobs; a name only, never NAME=VALUE. Repeat for more. The preview names it and never shows its value.`,
          }),
        ),
        confirm,
      }),
      {
        brief: message`Install each component's timer, and the jig command on PATH.`,
        description: message`Previews, and with --yes writes, each component's scheduled job and the jig command (~/.local/bin/jig), which runs the installed plugin copy, so a plugin update reaches it. Before each job the timer upgrades the plugin, at most once per upgrade.every, unless --no-upgrade or upgrade: off in the user file opts the machine out. Without a component named, it installs resource collection, and the dispatcher only when its machine file (~/.jig/dispatch.yaml) exists.`,
      },
    ),
    command(
      "uninstall",
      object({
        verb: constant("uninstall"),
        components,
        repository,
        machine: option("--machine", {
          description: message`Remove each component's job, not only what it holds for this repository; with no component named, the jig command too.`,
        }),
        confirm,
      }),
      {
        brief: message`Remove what install wrote.`,
        description: message`Previews, and with --yes removes, this repository's entry in resource collection; with --machine, each component's job as well.`,
      },
    ),
    upgradeCommand(),
    command(
      "doctor",
      object({
        verb: constant("doctor"),
        components,
        json: option("--json", {
          description: message`Print the checks as JSON.`,
        }),
      }),
      {
        brief: message`Check the machine, the plugin, each component and the repository's configuration.`,
        description: message`Checks Bun's version, that claude and codex resolve outside every git checkout, the plugin in each harness and the channel it follows, Claude Code's project- and local-scope installs of it (Claude Code loads the user-scope copy where both exist; one older than that copy, or whose directory is gone, fails), the jig command's launcher copy, each component's machine file, launcher copy, programs and last run, and the repository's configuration fit (offline). Each failure names the command that fixes it; exits 1 when any check fails.`,
      },
    ),
    command(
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
    ),
    command(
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
    ),
    command("run", object({ verb: constant("run"), components }), {
      brief: message`Run what each component's timer runs, now.`,
      description: message`Runs each component's scheduled command (jig gc --scheduled, jig dispatch --apply) as its timer would. Without a component named, it leaves out the dispatcher when its machine file does not exist.`,
    }),
  );
}

export type VerbArguments = InferValue<ReturnType<typeof verbCommands>>;
