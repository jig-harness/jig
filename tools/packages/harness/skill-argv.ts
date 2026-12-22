// Scope: the words that start a skill's script as `jig skill` does, for a test
// that runs one as a program of its own.
import { join } from "node:path";

const PROGRAM = join(import.meta.dir, "skill-program.ts");

/** What to give Bun to run `script` of `skill`; a file's name counts as the script's. */
export const scriptArgv = (skill: string, script: string): string[] => [
  PROGRAM,
  "skill",
  skill,
  script.replace(/\.ts$/, ""),
];
