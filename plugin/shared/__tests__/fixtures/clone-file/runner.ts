/**
 * Runs `forgeBranchFile` in its own process, so a test sets `PATH` (a Git
 * that reaches the forge's URL at a local repository, `git-shim.ts`) in that
 * process's environment and never in the test runner's.
 *
 * Usage: bun runner.ts <root> <repository> <branch> <path>
 * Prints the result as JSON.
 */
import { forgeBranchFile } from "../../../clone-file.ts";

const [root, repository, branch, path] = process.argv.slice(2);
console.log(
  JSON.stringify(
    await forgeBranchFile(root ?? ".", repository ?? "", branch ?? "", path ?? "", 20),
  ),
);
