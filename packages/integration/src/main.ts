// Scope: stand-in for the private integration runtime. It only reports which protocol it was built
// against, so the build checks have a self-contained artifact to install and
// run. Real code replaces it (packages/README.md).
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";

console.log(
  JSON.stringify({
    package: "@jig/integration",
    protocol: PROTOCOL_VERSION,
    messages: MESSAGE_KINDS.length,
  }),
);
