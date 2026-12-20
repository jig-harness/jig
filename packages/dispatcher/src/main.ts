// Scope: the dispatcher of an execution host. Its enrollment commands join,
// inspect and leave a hub, and its publisher's commands show and approve what
// waits to be pushed. Routing is still a stand-in: it routes one built-in
// work order and prints the result, so the build checks have a self-contained
// artifact to install and run (packages/README.md).
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION, type WorkOrder } from "@jig/protocol";
import { enroll, isEnrollment } from "./enrollment/cli.ts";
import {
  parseAntigravityFixtureScenario,
  runAntigravityFixtureScenario,
} from "./handlers/admit-antigravity-workload.ts";
import { routeWorkOrder } from "./handlers/route-work-order.ts";
import { isPublication, publication } from "./publisher/cli.ts";
import { host } from "@jig/protocol/bindings/host";
import { worker, runSteps } from "@jig/protocol/bindings/worker";

const order: WorkOrder = { id: "order-1", task: "check", attempt: 1 };

// The dispatcher's host and worker bindings. Given the path of a file of steps
// (packages/README.md), the installed program writes and reads those messages
// through them and prints the results.
const bindings = { host, worker };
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

if (isEnrollment(steps)) await enroll(steps, process.argv.slice(3));
else if (isPublication(steps)) publication(steps, process.argv.slice(3));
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
