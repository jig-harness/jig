// Scope: stand-in for the hosted hub server. It only reports which protocol it was built
// against, so the build checks have a self-contained artifact to install and
// run. Real code replaces it (packages/README.md).
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";

console.log(
  JSON.stringify({
    package: "@jig/hub",
    protocol: PROTOCOL_VERSION,
    messages: MESSAGE_KINDS.length,
  }),
);
