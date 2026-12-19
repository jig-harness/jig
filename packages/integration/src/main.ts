// Scope: stand-in for the private integration runtime. It reports which
// protocol it was built against, so the build checks have a self-contained
// artifact to install and run. Real code replaces it (packages/README.md).
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { integration, runSteps } from "@jig/protocol/bindings/integration";

// The integration runtime's binding. Given the path of a file of steps
// (packages/README.md), the installed program writes and reads those messages
// through them and prints the results.
const bindings = { integration };
const steps = process.argv[2];

if (steps === undefined)
  console.log(
    JSON.stringify({
      package: "@jig/integration",
      protocol: PROTOCOL_VERSION,
      messages: MESSAGE_KINDS.length,
    }),
  );
else
  console.log(
    JSON.stringify({
      package: "@jig/integration",
      results: runSteps(bindings, JSON.parse(readFileSync(steps, "utf8"))),
    }),
  );
