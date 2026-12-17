// Scope: stand-in for the dashboard the hub serves. It reports its heading
// and the protocol it was built against, so the build checks have a
// self-contained artifact to install and run. Real code replaces it
// (packages/README.md).
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { heading } from "./display.ts";

console.log(
  JSON.stringify({
    package: "@jig/app",
    protocol: PROTOCOL_VERSION,
    heading: heading(MESSAGE_KINDS.length),
  }),
);
