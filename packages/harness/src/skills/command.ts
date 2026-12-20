// Scope: `jig skill <skill> <script> [arguments...]`: one script of a skill,
// run inside the harness in the current checkout. The skill texts and the
// scripts themselves start every script this way. A script that only reads
// needs no installed set and no network of its own; anything it publishes is
// first proven again (`local/publication.ts`).
import { registerSignalHandler } from "../../../../plugin/shared/cleanup.ts";
import { mainExit } from "../../../../plugin/shared/cli.ts";
import { attempt } from "../../../../plugin/shared/outcome.ts";
import { guardPublications } from "../../../../plugin/shared/outbound/publication.ts";
import { MANAGED_MARK, personEnv } from "../agent-env.ts";
import type { Place } from "../installed.ts";
import { installedGuard } from "../local/publication.ts";
import { admissionFor } from "../local/run.ts";
import {
  errorName,
  exitCodeOf,
  guidance,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "../refusal.ts";
import type { Scripts } from "./script.ts";
import "./self.ts";

/** Each skill's table, loaded when one of its scripts is asked for. */
const SKILLS: Readonly<Record<string, () => Promise<Scripts>>> = {
  "change-areas": async () => (await import("./borrowed.ts")).CHANGE_AREAS,
  changelog: async () => (await import("./borrowed.ts")).CHANGELOG,
  "do-item": async () => (await import("./do-item/lib/table.ts")).DO_ITEM,
  followup: async () => (await import("./followup/lib/table.ts")).FOLLOWUP,
};

const refused = (refusal: Refusal): number => {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
};

/** The names `table` holds, for the message that refuses another. */
const names = (table: object): string => Object.keys(table).sort().join(", ");

const USAGE =
  "usage: jig skill [--cwd <directory>] <skill> <script> [arguments...]";

/** The arguments after `--cwd <directory>`, with this process moved there. */
function moved(args: readonly string[]): Outcome<readonly string[]> {
  if (args[0] !== "--cwd") return ok(args);
  const entered = attempt("invalid-request", "--cwd", () =>
    process.chdir(args[1] ?? ""),
  );
  return entered.ok
    ? ok(args.slice(2))
    : refuse(
        "invalid-request",
        `${USAGE}; that directory cannot be entered (${errorName(entered.failure.cause)})`,
      );
}

/** Runs the script the arguments name and returns its exit code. */
export async function runSkill(
  args: readonly string[],
  place: () => Place,
): Promise<number> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker runs no local script"),
    );
  const command = moved(args);
  if (!command.ok) return refused(command);
  const [skill = "", script = "", ...rest] = command.value;
  if (!Object.hasOwn(SKILLS, skill))
    return refused(
      refuse("invalid-request", `${USAGE}; the skills are ${names(SKILLS)}`),
    );
  const scripts = (await SKILLS[skill]?.()) ?? {};
  const load = Object.hasOwn(scripts, script) ? scripts[script] : undefined;
  if (load === undefined)
    return refused(
      refuse(
        "invalid-request",
        `${skill} has no script of that name; it has ${names(scripts)}`,
      ),
    );
  const stopped = new AbortController();
  using _cancellation = registerSignalHandler(() => stopped.abort());
  guardPublications(
    installedGuard(place(), (installed, at, env, signal) =>
      admissionFor(
        installed,
        at,
        personEnv(env),
        AbortSignal.any([stopped.signal, signal]),
      ),
    ),
  );
  // A script reads its arguments where Bun puts them for a script of its own.
  process.argv = [process.argv[0] ?? "", `${skill}/${script}`, ...rest];
  const main = await load();
  return await mainExit(script, main);
}
