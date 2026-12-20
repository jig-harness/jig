// Scope: where the skills' scripts are and how one is started from another. A
// script is known by its path in a checkout. The compiled harness holds no
// files, so there the same path only names the script, and starting it starts
// the harness again. The same holds under `jig skill` from a checkout: a child
// that skipped the harness would publish without the proof it makes first.
import { basename, dirname, join, resolve } from "node:path";
import { runningCompiled } from "../../../../../../plugin/shared/bun-child.ts";
import { shellQuote } from "../../../../../../plugin/shared/drive/cli.ts";
import { tsArgv } from "../../../../../../plugin/shared/drive/proc.ts";
import { publicationsGuarded } from "../../../../../../plugin/shared/outbound/publication.ts";
import { skillArgv } from "../../../../../../plugin/shared/skill-program.ts";

const SCRIPTS = resolve(import.meta.dir, "..");
const PLUGIN_SKILLS = resolve(
  import.meta.dir,
  "../../../../../../plugin/skills",
);

/** The path of drive-pr's script `name`. */
export const driveScript = (name: string): string =>
  join(SCRIPTS, `${name}.ts`);

/** The path of script `name` of another skill. */
export const skillScript = (skill: string, name: string): string =>
  join(PLUGIN_SKILLS, skill, "scripts", `${name}.ts`);

/** Whether this process is the harness, so its scripts are started through it. */
const inHarness = (): boolean => runningCompiled() || publicationsGuarded();

/** The skill and the name of the script at `path`; `undefined` for any other file. */
function named(path: string): { skill: string; name: string } | undefined {
  const at = dirname(resolve(path));
  const name = basename(path, ".ts");
  if (at === SCRIPTS) return { skill: "drive-pr", name };
  const skill = basename(dirname(at));
  return at === join(PLUGIN_SKILLS, skill, "scripts")
    ? { skill, name }
    : undefined;
}

/** The command that runs the script at `path` with `args`, in directory `cwd` when given. */
export function scriptArgv(
  path: string,
  args: readonly string[] = [],
  cwd?: string,
): string[] {
  const script = inHarness() ? named(path) : undefined;
  if (script !== undefined)
    return skillArgv(script.skill, script.name, args, cwd);
  if (cwd === undefined) return tsArgv(path, [...args]);
  return ["bun", "--cwd", cwd, path, ...args];
}

/** The start of a command line a person or an agent can copy to run the script at `path`; its arguments follow. */
export function scriptCommand(path: string): string {
  const argv = inHarness() ? scriptArgv(path) : ["bun", path];
  return argv.map(shellQuote).join(" ");
}

/** A command line contains a running driver: `drive.ts` as a path token, or the harness running `drive-pr drive`. */
export const DRIVER_COMMAND =
  /(^|[\s/\\])(?:drive\.ts["']?|skill (?:--cwd \S+ )?drive-pr drive)(\s|$)/;
