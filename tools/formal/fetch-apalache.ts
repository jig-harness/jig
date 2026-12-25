// Installs the Apalache version formal/hub/index.json pins under ~/.quint,
// unless it is there. The model tests start several servers at once and each
// would install it, so CI does this once before them
// (.github/workflows/gates.yml, the formal-proofs job).
//
//   bun tools/formal/fetch-apalache.ts [root]
//
// Exit 0: Apalache is installed. 1: the install did not leave it there.
// Exit 2: the index is invalid.
import { join, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { loadIndex } from "./hub-models/index-file.ts";
import { installApalache } from "./hub-models/server.ts";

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
      console.error(`apalache: ${apalache} was not installed: ${problem}`);
      return 1;
    }
    console.log(`apalache: ${apalache} is installed`);
    return 0;
  });
