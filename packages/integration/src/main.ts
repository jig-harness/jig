import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { buildLine } from "@jig/protocol/build-identity";
import { integration, runSteps } from "@jig/protocol/bindings/integration";

export type { PollClock, PollTimeout } from "./clock.ts";
export { createHubTransport } from "./hub-transport.ts";
export type { HubTransportOptions } from "./hub-transport.ts";
export { pollFailureOf } from "./intake.ts";
export { poll } from "./poller.ts";
export type {
  PollLimits,
  PollOptions,
  PollRepair,
  PollResult,
} from "./poller.ts";
export type {
  InventoryPage,
  ObservationPage,
  PollSource,
  PollTarget,
  ReadContext,
} from "./pages.ts";
export type {
  IntakeTransport,
  InventoryBoundary,
  PollDiagnostic,
  PollDiagnosticHandler,
  PollFailure,
  PollStatus,
} from "./intake.ts";

// Keep the installed protocol report and binding checks available to host operators.
if (import.meta.main) {
  const steps = process.argv[2];
  if (steps === undefined) {
    console.log(
      JSON.stringify({
        package: "@jig/integration",
        protocol: PROTOCOL_VERSION,
        messages: MESSAGE_KINDS.length,
      }),
    );
  } else if (steps === "--version") {
    console.log(buildLine("jig-integration", PROTOCOL_VERSION));
  } else {
    console.log(
      JSON.stringify({
        package: "@jig/integration",
        results: runSteps(
          { integration },
          JSON.parse(readFileSync(steps, "utf8")),
        ),
      }),
    );
  }
}
