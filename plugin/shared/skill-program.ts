/**
 * How a script of a skill is started as a program of its own: through the
 * standalone harness, which holds the skills' scripts. In the harness itself
 * that is the harness's own command (`setSkillProgram`, which it calls on
 * start); in the plugin it is the launcher, which finds and checks the
 * installed harness (`runtime/standalone-harness.ts`).
 */
import { join } from "node:path";
import { bunChildEnv } from "./bun-child.ts";
import { projectSkill } from "./consumer.ts";
import { run, type RunOptions, type RunResult, tsArgv } from "./proc.ts";
import { inSourceCheckout } from "./records/source.ts";

/**
 * The TypeScript program the tests run the scripts with in place of the
 * harness: no harness is installed where they run. Read only in a source
 * checkout, so nothing an installed plugin or harness is given replaces it.
 */
const TEST_PROGRAM = "JIG_TEST_SKILL_PROGRAM";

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

/** What starts the harness here. */
function starter(): readonly string[] {
  const test = process.env[TEST_PROGRAM] ?? "";
  if (test !== "" && inSourceCheckout())
    return [process.execPath, "--no-env-file", test];
  return program ?? launcher();
}

/** The command that runs `script` of `skill` with `args`. */
export const skillArgv = (
  skill: string,
  script: string,
  args: readonly string[] = [],
  cwd?: string,
): string[] => [
  ...starter(),
  "skill",
  ...(cwd === undefined ? [] : ["--cwd", cwd]),
  skill,
  script,
  ...args,
];

/**
 * The command that runs `script` of another skill: the repository's own copy
 * of that skill (`.claude/skills/<skill>`) when it has one, else the
 * harness's. A copy that lacks the script fails when it runs, so a broken
 * copy is never read as none. Start it with `runSibling` in code the harness
 * holds.
 */
function siblingArgv(
  skill: string,
  script: string,
  args: readonly string[] = [],
): string[] {
  const project = projectSkill(skill);
  return project === null
    ? skillArgv(skill, script, args)
    : tsArgv(join(project, "scripts", `${script}.ts`), [...args]);
}

/** Runs what `siblingArgv` names; a repository's own copy runs under this same runtime. */
export function runSibling(
  skill: string,
  script: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return run(
    siblingArgv(skill, script, args),
    projectSkill(skill) === null
      ? options
      : { ...options, env: bunChildEnv(options.env ?? process.env) },
  );
}
