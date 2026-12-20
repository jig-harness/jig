/**
 * How one skill starts a script of a sibling skill (`siblingSkill` in
 * `consumer.ts` finds it). A sibling that carries its own `scripts/` directory,
 * such as a repository's own copy of a skill, runs its own file. One that is
 * the skill text alone keeps its scripts in the standalone harness, and so
 * does every sibling when this code itself runs inside the harness.
 */
import { existsSync, lstatSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { runningCompiled } from "./bun-child.ts";
import { tsArgv } from "./proc.ts";
import { skillArgv } from "./skill-program.ts";

/** The command that runs script `name` of the skill at `root` with `args`; `null` when the skill is not there or not complete. */
export function siblingScript(
  root: string,
  name: string,
  args: string[] = [],
): string[] | null {
  const compiled = runningCompiled();
  const isDirectory = statSync(root, { throwIfNoEntry: false })?.isDirectory();
  if (isDirectory !== true && !compiled) return null;
  const own = join(root, "scripts");
  // A dangling link is the sibling's own incomplete install.
  if (lstatSync(own, { throwIfNoEntry: false }) !== undefined) {
    const file = join(own, `${name}.ts`);
    return existsSync(file) ? tsArgv(file, args) : null;
  }
  return compiled || existsSync(join(root, "SKILL.md"))
    ? skillArgv(basename(root), name, args)
    : null;
}
