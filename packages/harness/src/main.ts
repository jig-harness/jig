// Scope: stand-in for the standalone local harness. It only reports which protocol it was built
// against, so the build checks have a self-contained artifact to install and
// run. Real code replaces it (packages/README.md).
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";

console.log(
  JSON.stringify({
    package: "@jig/harness",
    protocol: PROTOCOL_VERSION,
    messages: MESSAGE_KINDS.length,
  }),
);
