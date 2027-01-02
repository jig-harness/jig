// Scope: the one frame every `jig` command line is parsed in: Optique's
// `runParser` with Jig's help, version, completion and usage-error handling.
// Help, version and completion print to standard output and end the run with
// exit 0; a refused command line prints its error and usage to standard error
// and ends it with exit 2.
import type { Parser } from "@optique/core";
import { ExitError } from "../../../plugin/shared/cli.ts";
import { failureFields } from "../../../plugin/shared/errors.ts";
import { log, logEnabled } from "../../../plugin/shared/log.ts";

/** The command line's exit status for an exit the parser or the command ended. */
export const USAGE_EXIT = 2;

/** Parses `argv` as `jig <argv>`; help, completion and refusals end the run through an `ExitError`. */
export async function runFrame<T>(
  parser: Parser<"sync" | "async", T, unknown>,
  argv: readonly string[],
  options: { readonly version?: string } = {},
): Promise<T> {
  const { message, runParser } = await import(
    "../../../plugin/shared/vendor/optique.mjs"
  );
  const stop = (code: number): never => {
    throw new ExitError(code);
  };
  return runParser(parser, "jig", argv, {
    brief: message`Jig's machine-level tools: the commands that install, upgrade, check, remove and report on the installed harness, resource collection, and the provider budget report.`,
    showChoices: true,
    help: { command: true, option: true, onShow: stop },
    completion: { command: true, onShow: stop },
    ...(options.version === undefined
      ? {}
      : {
          version: {
            value: options.version,
            option: true,
            onShow: stop,
          },
        }),
    onError: () => stop(USAGE_EXIT),
  }) as T;
}

/** An exit carries its message to standard error; anything else is logged and exits 1. */
export function ended(error: unknown): number {
  if (error instanceof ExitError) {
    if (error.message !== `exit ${error.code}`) console.error(error.message);
    return error.code;
  }
  log.error(error instanceof Error ? error.message : String(error));
  if (logEnabled("debug")) log.debug("stack", failureFields(error));
  return 1;
}
