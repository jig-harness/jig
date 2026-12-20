/**
 * How a script of a skill is started as a program of its own: through the
 * standalone harness, which holds the skills' scripts. In the harness itself
 * that is the harness's own command (`setSkillProgram`, which it calls on
 * start); in the plugin it is the launcher, which finds and checks the
 * installed harness (`runtime/standalone-harness.ts`).
 */
import { join } from "node:path";

/** The plugin root matched by the launcher against the installation record. */
export const SKILL_PLUGIN_ROOT = "JIG_SKILL_PLUGIN_ROOT";

let program: readonly string[] | undefined;

/** Says how this process starts the harness, when it is the harness. */
export function setSkillProgram(command: readonly string[]): void {
  program = command;
}

/** The plugin's launcher of the installed harness. */
function launcher(): readonly string[] {
  const runtime = join(import.meta.dir, "..", "runtime");
  return [
    process.execPath,
    "--no-env-file",
    `--config=${join(runtime, "bunfig.toml")}`,
    join(runtime, "standalone-harness.ts"),
    "--",
  ];
}

/** The command that runs `script` of `skill` with `args`, in directory `cwd` when given and else in the caller's. */
export const skillArgv = (
  skill: string,
  script: string,
  args: readonly string[] = [],
  cwd?: string,
): string[] => [
  ...(program ?? launcher()),
  "skill",
  ...(cwd === undefined ? [] : ["--cwd", cwd]),
  skill,
  script,
  ...args,
];
