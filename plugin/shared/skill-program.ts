/**
 * How a script of a skill is started as a program of its own: through the
 * standalone harness, which holds the skills' scripts. In the harness itself
 * that is the harness's own command (`setSkillProgram`, which it calls on
 * start); in the plugin it is the launcher, which finds and checks the
 * installed harness (`runtime/standalone-harness.ts`).
 */
import { join } from "node:path";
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

/** The command that runs `script` of `skill` with `args`, in directory `cwd` when given and else in the caller's. */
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
