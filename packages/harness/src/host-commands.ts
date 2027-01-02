// Scope: the commands that run on this machine alone: `jig gc` collects what
// agent sessions leave behind, `jig budget` reports what outside calls spent.
// Neither needs a hub, a plugin or the network, so neither checks the
// installed set on each start; `jig gc install` schedules the installed
// harness and so reads it.
import type { Parser } from "@optique/core";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { setLogScript } from "../../../plugin/shared/log.ts";
import { MANAGED_MARK } from "./agent-env.ts";
import { type Place, readInstalled } from "./installed.ts";
import { ended, runFrame } from "./command-frame.ts";
import { exitCodeOf, guidance, refuse } from "./refusal.ts";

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
  const { map, or } = vendor;
  // Wrapping in `or(...)` keeps Optique's multi-command error wording identical to the full parser.
  const parser = or(
    map(definition as Parser<"sync", unknown, unknown>, (args) => ({ args })),
  );
  const parsed = await runFrame(parser, [name, ...argv]);
  return (parsed as { args: T }).args;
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
      const { reapStateMain } = await import("./skills/drive-pr/reap-state.ts");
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
      const code = await gcMain(args, { installedProgram: program });
      const { mode } = args as { readonly mode?: string };
      if (mode === "scheduled" || mode === "collect") {
        const { pruneEarlier } = await import("./switch/prune.ts");
        await pruneEarlier(place());
      }
      return code;
    });
  } catch (error) {
    return ended(error);
  }
}
