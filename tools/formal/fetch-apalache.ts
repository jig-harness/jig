// Installs the Apalache version formal/hub/index.json pins under ~/.quint,
// unless it is there, and starts it once: a cache can hold half of one. The
// model tests start several servers at once and each would install it, so CI
// does this once before them (.github/workflows/gates.yml, the formal-proofs
// job). It needs Java, as the tests do.
//
//   bun tools/formal/fetch-apalache.ts [root]
//
// Exit 0: Apalache runs. 1: the install failed or left none, or it does not run.
// Exit 2: the index is invalid.
import { join, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { loadIndex } from "./hub-models/index-file.ts";
import { apalacheProblem, installApalache } from "./hub-models/server.ts";

if (import.meta.main)
  cli(async () => {
    const root = resolve(process.argv[2] ?? join(import.meta.dir, "../.."));
    const loaded = loadIndex(root);
    if (loaded.index === undefined) {
      console.error(`apalache: ${loaded.problems.join("; ")}`);
      return 2;
    }
    const { apalache } = loaded.index.tools;
    const problem = await installApalache(loaded.index, process.env);
    if (problem !== undefined) {
      console.error(`apalache: installing ${apalache} failed; ${problem}`);
      return 1;
    }
    const broken = await apalacheProblem(loaded.index, process.env);
    if (broken !== undefined) {
      console.error(
        `apalache: ${apalache} is there but does not run; ${broken}`,
      );
      return 1;
    }
    console.log(`apalache: ${apalache} is installed and runs`);
    return 0;
  });
