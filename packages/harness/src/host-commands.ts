// Scope: the commands that run on this machine alone: `jig gc` collects what
// agent sessions leave behind, `jig budget` reports what outside calls spent.
// Neither needs a hub, a plugin or the network, so neither checks the
// installed set on each start; `jig gc install` schedules the installed
// harness and so reads it.
import type { Parser } from "@optique/core";
import { ExitError } from "../../../plugin/shared/cli.ts";
import { failureFields } from "../../../plugin/shared/errors.ts";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { log, logEnabled, setLogScript } from "../../../plugin/shared/log.ts";
import { MANAGED_MARK } from "./agent-env.ts";
import { type Place, readInstalled } from "./installed.ts";
import { exitCodeOf, guidance, refuse } from "./refusal.ts";

/** The command line's exit status for an exit the parser or the command ended. */
const USAGE_EXIT = 2;

/** `reap-state` is internal: drive-pr's state reaper, which `jig gc` runs as a child. */
export type HostCommand = "gc" | "budget" | "reap-state";

/** Parses `argv` as Jig's top-level parser does for one command: help, completion and refusals end the run. */
async function parse<T>(
  name: "gc" | "budget",
  argv: readonly string[],
): Promise<T> {
  const [vendor, definition] = await Promise.all([
    import("../../../plugin/shared/vendor/optique.mjs"),
    name === "gc"
      ? import("./gc/command.ts").then((module) => module.gcCommand)
      : import("./budget/command.ts").then((module) => module.budgetCommand),
  ]);
  const { map, message, or, runParser } = vendor;
  const stop = (code: number): never => {
    throw new ExitError(code);
  };
  // Wrapping in `or(...)` keeps Optique's multi-command error wording identical to the full parser.
  const parser = or(
    map(definition as Parser<"sync", unknown, unknown>, (args) => ({ args })),
  );
  const parsed = (await runParser(parser, "jig", [name, ...argv], {
    brief: message`Jig's machine-level tools: resource collection, the commands that install, upgrade, check, remove, report on and run them, and the provider budget report.`,
    showChoices: true,
    help: { command: true, option: true, onShow: stop },
    completion: { command: true, onShow: stop },
    onError: () => stop(USAGE_EXIT),
  })) as { args: T };
  return parsed.args;
}

/** An exit carries its message to standard error; anything else is logged and exits 1. */
function ended(error: unknown): number {
  if (error instanceof ExitError) {
    if (error.message !== `exit ${error.code}`) console.error(error.message);
    return error.code;
  }
  log.error(error instanceof Error ? error.message : String(error));
  if (logEnabled("debug")) log.debug("stack", failureFields(error));
  return 1;
}

/** The program `jig gc install` schedules: the installed harness, or why there is none. */
function installedProgram(
  place: () => Place,
): () => Outcome<string, "not-installed"> {
  return () => {
    const installed = readInstalled(place());
    return installed.ok
      ? ok(installed.value.record.harness.path)
      : failed(
          "not-installed",
          `jig gc install schedules the installed harness: ${guidance(installed).trim()}`,
        );
  };
}

/** Runs `jig gc` or `jig budget`: parse as the full command line would, then run inside the caller's name. `program` names what `jig gc install` schedules; by default the installed harness. */
export async function runHostCommand(
  name: HostCommand,
  argv: readonly string[],
  place: () => Place,
  program: () => Outcome<string, "not-installed"> = installedProgram(place),
): Promise<number> {
  setLogScript("jig");
  if (name !== "budget" && process.env[MANAGED_MARK] !== undefined) {
    const refusal = refuse(
      "effect-forbidden",
      "a managed worker collects nothing",
    );
    process.stderr.write(guidance(refusal));
    return exitCodeOf(refusal.code);
  }
  try {
    if (name === "reap-state") {
      const { reapStateMain } = await import(
        "../../../plugin/skills/drive-pr/scripts/reap-state.ts"
      );
      return await reapStateMain(argv);
    }
    const args = await parse<never>(name, argv);
    const { withCaller } = await import(
      "../../../plugin/shared/outbound/ledger.ts"
    );
    return await withCaller(`skill:${name}`, async () => {
      if (name === "budget") {
        const { budgetMain } = await import("./budget/main.ts");
        return budgetMain(args);
      }
      const { gcMain } = await import("./gc/cli.ts");
      return gcMain(args, { installedProgram: program });
    });
  } catch (error) {
    return ended(error);
  }
}
