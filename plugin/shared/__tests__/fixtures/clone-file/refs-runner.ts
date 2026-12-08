/**
 * Runs `forgeRefs` in its own process, so a test sets `PATH` (a Git that
 * reaches the forge's URL at a local repository, `git-shim.ts`) in that
 * process's environment and never in the test runner's.
 *
 * Usage: bun refs-runner.ts <root> <repository>
 * Prints the result as JSON, each map as an object.
 */
import { forgeRefs } from "../../../clone-refs.ts";

const [root, repository] = process.argv.slice(2);
const read = await forgeRefs(root ?? ".", repository ?? "", 20);
console.log(
  JSON.stringify(
    read.ok
      ? {
          ok: true,
          heads: Object.fromEntries(read.value.heads),
          tags: Object.fromEntries(read.value.tags),
        }
      : read,
  ),
);
