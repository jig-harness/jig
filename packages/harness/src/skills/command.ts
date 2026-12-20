// Scope: `jig skill <skill> <script> [arguments...]`: one script of a skill,
// run inside the harness in the current checkout. The skill texts and the
// scripts themselves start every script this way. A script that only reads
// needs no installed set and no network of its own; anything it publishes is
// first proven again (`local/publication.ts`).
import { mainExit } from "../../../../plugin/shared/cli.ts";
import { guardPublications } from "../../../../plugin/shared/outbound/publication.ts";
import { MANAGED_MARK, personEnv } from "../agent-env.ts";
import type { Place } from "../installed.ts";
import { installedGuard } from "../local/publication.ts";
import { admissionFor } from "../local/run.ts";
import { exitCodeOf, guidance, type Refusal, refuse } from "../refusal.ts";
import type { Scripts } from "./script.ts";
import "./self.ts";

/** Each skill's table, loaded when one of its scripts is asked for. */
const SKILLS: Readonly<Record<string, () => Promise<Scripts>>> = {};

const refused = (refusal: Refusal): number => {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
};

/** The names `table` holds, for the message that refuses another. */
const names = (table: object): string => Object.keys(table).sort().join(", ");

/** Runs the script the arguments name and returns its exit code. */
export async function runSkill(
  args: readonly string[],
  place: () => Place,
): Promise<number> {
  const [skill = "", script = "", ...rest] = args;
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker runs no local script"),
    );
  if (!Object.hasOwn(SKILLS, skill))
    return refused(
      refuse(
        "invalid-request",
        `usage: jig skill <skill> <script> [arguments...]; the skills are ${names(SKILLS)}`,
      ),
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
  guardPublications(
    installedGuard(place(), (installed, at, env) =>
      admissionFor(installed, at, personEnv(env), new AbortController().signal),
    ),
  );
  // A script reads its arguments where Bun puts them for a script of its own.
  process.argv = [process.argv[0] ?? "", `${skill}/${script}`, ...rest];
  const main = await load();
  return mainExit(script, main);
}
