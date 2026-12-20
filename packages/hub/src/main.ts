import { run } from "./program/run.ts";
import {
  isRecoveryCommand,
  runRecoveryCommand,
} from "./program/recovery-commands.ts";
// Import the installed bundle to start the Hub with a verified configuration,
// export its composable viewer feed, and replay its protocol bindings for
// package checks.
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { admin } from "@jig/protocol/bindings/admin";
import { browser } from "@jig/protocol/bindings/browser";
import { cli } from "@jig/protocol/bindings/cli";
import { host } from "@jig/protocol/bindings/host";
import { integration } from "@jig/protocol/bindings/integration";
import { mcp, runSteps } from "@jig/protocol/bindings/mcp";
export * from "./server.ts";
export {
  createRecoveredViewerWorkStore,
  type RecoveredViewerWorkOptions,
} from "./adapters/viewer/recovered-work-store.ts";
export { createViewerOperations } from "./viewer/operations.ts";
export type {
  ViewerAccess,
  ViewerProjection,
  ViewerTokenDirectory,
  ViewerTokenTransaction,
} from "./core/viewer/ports.ts";
export { createWorkRequests } from "./core/viewer/work-requests.ts";
export {
  createPrivateViewerFeed,
  type PrivateViewerFeedOptions,
} from "./viewer/http.ts";

// Every binding the hub answers on its listeners. Given the path of a file of
// steps (packages/README.md), the installed program writes and reads those
// messages through them and prints the results.
const bindings = { admin, browser, cli, host, integration, mcp };
if (import.meta.main) {
  const steps = process.argv[2];
  if (steps === "start" || steps === "provision")
    await run(steps, process.argv.slice(3));
  else if (isRecoveryCommand(steps))
    await runRecoveryCommand(steps, process.argv.slice(3));
  else if (steps === undefined)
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
}
