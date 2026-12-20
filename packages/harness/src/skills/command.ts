// Scope: `jig skill <skill> <script> [arguments...]`: one script of a skill,
// run inside the harness in the current checkout. The skill texts and the
// scripts themselves start every script this way. A script that only reads
// needs no installed set and no network of its own; anything it publishes is
// first proven again (`local/publication.ts`). A command the caller typed and a
// script only starts (`foreground-wait launch -- <command>`, and what
// `pass-guard` lets through) is the caller's act, not the script's, and is not
// proven here.
import { mainExit } from "../../../../plugin/shared/cli.ts";
import { guardPublications } from "../../../../plugin/shared/outbound/publication.ts";
import { MANAGED_MARK, personEnv } from "../agent-env.ts";
import type { Place } from "../installed.ts";
import { installedGuard } from "../local/publication.ts";
import { admissionFor } from "../local/run.ts";
import { exitCodeOf, guidance, type Refusal, refuse } from "../refusal.ts";
import type { Scripts } from "./script.ts";
import "./self.ts";

type Guard = ReturnType<typeof installedGuard>;

/** Each skill's table, loaded when one of its scripts is asked for. */
const SKILLS: Readonly<Record<string, () => Promise<Scripts>>> = {
  "drive-pr": async () => (await import("./drive-pr/lib/table.ts")).DRIVE_PR,
  "resolve-conflicts": async () =>
    (await import("./borrowed.ts")).RESOLVE_CONFLICTS,
  "resolve-review-comments": async () =>
    (await import("./borrowed.ts")).RESOLVE_REVIEW_COMMENTS,
};

const refused = (refusal: Refusal): number => {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
};

/** The names `table` holds, for the message that refuses another. */
const names = (table: object): string => Object.keys(table).sort().join(", ");

const USAGE =
  "usage: jig skill [--cwd <directory>] <skill> <script> [arguments...]";

/** The arguments after `--cwd <directory>`, with this process moved there, or why it cannot be. */
function moved(args: readonly string[]): readonly string[] | Refusal {
  if (args[0] !== "--cwd") return args;
  try {
    process.chdir(args[1] ?? "");
    return args.slice(2);
  } catch (error) {
    return refuse(
      "invalid-request",
      `${USAGE}; that directory cannot be entered: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The proof this installation makes before a publication (`OP-ID-11`). */
export const placeGuard = (place: Place): Guard =>
  installedGuard(place, (installed, at, env) =>
    admissionFor(installed, at, personEnv(env), new AbortController().signal),
  );

/** Runs the script the arguments name, each publication first asking `guard`, and returns its exit code. */
export async function runSkill(
  args: readonly string[],
  guard: () => Guard,
): Promise<number> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker runs no local script"),
    );
  const command = moved(args);
  if ("code" in command) return refused(command);
  const [skill = "", script = "", ...rest] = command;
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
  guardPublications(guard());
  // A script reads its arguments where Bun puts them for a script of its own.
  process.argv = [process.argv[0] ?? "", `${skill}/${script}`, ...rest];
  const main = await load();
  return mainExit(script, main);
}
