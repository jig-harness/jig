// Scope: the installed command-line probe for the dashboard's protocol.
// The browser entry point is relay.ts.
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { buildLine } from "@jig/protocol/build-identity";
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
else if (steps === "--version")
  console.log(buildLine("jig-dashboard", PROTOCOL_VERSION));
else
  console.log(
    JSON.stringify({
      package: "@jig/app",
      results: runSteps(bindings, JSON.parse(readFileSync(steps, "utf8"))),
    }),
  );
