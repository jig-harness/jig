#!/usr/bin/env bun
/**
 * Installed command entry point: bun <plugin>/jig.ts <command> …, and what
 * the `jig` command on `PATH` runs.
 *
 * The lifecycle verbs (`runtime/verbs.ts`: install, uninstall, upgrade,
 * doctor) write, refresh and check the `jig` command and the plugin's
 * installation. Their parsers (`runtime/verb-commands.ts`) are loaded apart
 * from their implementations, so `--help`, `completion` and withheld
 * `upgrade --scheduled` ticks never load the heavy modules.
 */
import { fileURLToPath } from "node:url";
import type { VerbArguments } from "./runtime/verb-commands.ts";
import { ExitError, runMain } from "./shared/cli.ts";
import type { Parser } from "./shared/vendor/optique.mjs";

export type ParsedCommand = VerbArguments;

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
    brief: message`Jig's plugin tools: the commands that install, upgrade and check the jig command and the plugin.`,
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

/**
 * The parsed command line. Help and completion scripts go to standard
 * output, a refused command line's error and usage to standard error, and
 * each ends the run with its exit code (0, or 2 for a refusal).
 */
export async function parseCommandLine(
  argv: readonly string[],
): Promise<ParsedCommand> {
  const { verbCommands } = await import("./runtime/verb-commands.ts");
  return runOptique(verbCommands(), argv);
}

/** A command line's exit carries its message to standard error; anything else reaches `runMain`. */
function reportExit(error: unknown): void {
  if (error instanceof ExitError) console.error(error.message);
}

export async function main(argv: string[]): Promise<number> {
  const script = fileURLToPath(import.meta.url);
  const parsed = await parseCommandLine(argv);
  try {
    const { runVerb } = await import("./runtime/verbs.ts");
    return await runVerb(parsed, { script });
  } catch (error) {
    reportExit(error);
    throw error;
  }
}
if (import.meta.main) runMain("jig", () => main(process.argv.slice(2)));
