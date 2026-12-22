// Scope: how the harness starts itself. The compiled program is one
// executable that holds its own sources; from a checkout the same commands
// run through Bun. Every child that re-runs a harness command starts here.
import { join } from "node:path";
import { runningCompiled } from "../../../plugin/shared/bun-child.ts";

/** The command that runs the harness command `args` in a new process. */
export function selfCommand(args: readonly string[]): string[] {
  return runningCompiled()
    ? [process.execPath, ...args]
    : [
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "main.ts"),
        ...args,
      ];
}
