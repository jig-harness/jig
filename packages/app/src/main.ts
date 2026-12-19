// Scope: stand-in for the dashboard the hub serves. It reports its heading and
// the protocol it was built against, so the build checks have a self-contained
// artifact to install and run. Real code replaces it (packages/README.md).
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { heading } from "./display.ts";
import { browser, runSteps } from "@jig/protocol/bindings/browser";

// The dashboard's browser binding. Given the path of a file of steps
// (packages/README.md), the installed program writes and reads those messages
// through them and prints the results.
const bindings = { browser };
const steps = process.argv[2];

if (steps === undefined)
  console.log(
    JSON.stringify({
      package: "@jig/app",
      protocol: PROTOCOL_VERSION,
      heading: heading(MESSAGE_KINDS.length),
    }),
  );
else
  console.log(
    JSON.stringify({
      package: "@jig/app",
      results: runSteps(bindings, JSON.parse(readFileSync(steps, "utf8"))),
    }),
  );
