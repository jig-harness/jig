// Scope: stand-in for the hosted hub server. It reports which protocol it was
// built against and runs steps through its bindings, so the build checks have a
// self-contained artifact to install and run. Real code replaces it
// (packages/README.md).
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { admin } from "@jig/protocol/bindings/admin";
import { browser } from "@jig/protocol/bindings/browser";
import { cli } from "@jig/protocol/bindings/cli";
import { host } from "@jig/protocol/bindings/host";
import { integration } from "@jig/protocol/bindings/integration";
import { mcp, runSteps } from "@jig/protocol/bindings/mcp";

// Every binding the hub answers on its listeners. Given the path of a file of
// steps (packages/README.md), the installed program writes and reads those
// messages through them and prints the results.
const bindings = { admin, browser, cli, host, integration, mcp };
const steps = process.argv[2];

if (steps === undefined)
  console.log(
    JSON.stringify({
      package: "@jig/hub",
      protocol: PROTOCOL_VERSION,
      messages: MESSAGE_KINDS.length,
    }),
  );
else
  console.log(
    JSON.stringify({
      package: "@jig/hub",
      results: runSteps(bindings, JSON.parse(readFileSync(steps, "utf8"))),
    }),
  );
