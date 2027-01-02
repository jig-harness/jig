// Scope: the dispatcher of an execution host. Its enrollment commands join,
// inspect and leave a hub. Host commands manage attempts and publisher
// commands show and approve proposals. Without a command the program routes
// one built-in work order for the artifact checks (packages/README.md).
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION, type WorkOrder } from "@jig/protocol";
import { buildLine } from "@jig/protocol/build-identity";
import { enroll, isEnrollment } from "./enrollment/cli.ts";
import { ghWrapper } from "./gh-wrapper.ts";
import {
  parseAntigravityFixtureScenario,
  runAntigravityFixtureScenario,
} from "./handlers/admit-antigravity-workload.ts";
import { routeWorkOrder } from "./handlers/route-work-order.ts";
import { host, isHostCommand } from "./host/cli.ts";
import { host as hostBinding } from "@jig/protocol/bindings/host";
import { switchPackages } from "./host/switch.ts";
import { waiting } from "./host/waiting.ts";
import { isPublication, publication } from "./publisher/cli.ts";
import { worker, runSteps } from "@jig/protocol/bindings/worker";

const order: WorkOrder = { id: "order-1", task: "check", attempt: 1 };

// The dispatcher's host and worker bindings. Given the path of a file of steps
// (packages/README.md), the installed program writes and reads those messages
// through them and prints the results.
const bindings = { host: hostBinding, worker };
const steps = process.argv[2];

function runAntigravityFixtureFlag(fixturePath: string | undefined): void {
  if (fixturePath === undefined || fixturePath === "") {
    console.log(
      JSON.stringify({
        package: "@jig/dispatcher",
        error: "antigravity-fixture option requires a fixture JSON file path",
      }),
    );
    process.exitCode = 2;
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(fixturePath, "utf8"));
  } catch (error) {
    console.log(
      JSON.stringify({
        package: "@jig/dispatcher",
        error: `could not read antigravity fixture: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );
    process.exitCode = 2;
    return;
  }
  const scenario = parseAntigravityFixtureScenario(raw);
  if (scenario === null) {
    console.log(
      JSON.stringify({
        package: "@jig/dispatcher",
        error: "invalid antigravity fixture scenario",
      }),
    );
    process.exitCode = 2;
    return;
  }
  console.log(
    JSON.stringify({
      package: "@jig/dispatcher",
      antigravity: runAntigravityFixtureScenario(scenario),
    }),
  );
}

if (steps === "--version")
  console.log(buildLine("jig-dispatcher", PROTOCOL_VERSION));
else if (isEnrollment(steps)) await enroll(steps, process.argv.slice(3));
else if (isPublication(steps)) publication(steps, process.argv.slice(3));
else if (isHostCommand(steps)) await host(steps, process.argv.slice(3));
else if (steps === "switch") await switchPackages(process.argv.slice(3));
else if (steps === "waiting") await waiting(process.argv.slice(3));
else if (steps === "gh-wrapper")
  process.exitCode = ghWrapper(process.argv.slice(3));
else if (steps === undefined)
  console.log(
    JSON.stringify({
      package: "@jig/dispatcher",
      protocol: PROTOCOL_VERSION,
      messages: MESSAGE_KINDS.length,
      routing: routeWorkOrder(order),
    }),
  );
else if (steps === "--antigravity-fixture")
  runAntigravityFixtureFlag(process.argv[3]);
else
  console.log(
    JSON.stringify({
      package: "@jig/dispatcher",
      results: runSteps(bindings, JSON.parse(readFileSync(steps, "utf8"))),
    }),
  );
