// Scope: the hosted hub contract's operation registry, the declaration of
// design/hub-protocol/schemas/registry.json.
import type { Registry } from "./entry.ts";
import { operationsPart1 } from "./operations-1.ts";
import { operationsPart2 } from "./operations-2.ts";
import { operationsPart3 } from "./operations-3.ts";

export const registry: Registry = {
  comment:
    "Single-source-of-truth operation registry mapping every OP-* operation ID, route, audience, direction, version, scope, idempotencyClass, alternate replies, sub-operations, feed events, and shared frames to canonical JSON Schema definitions.",
  version: 1,
  operations: [...operationsPart1, ...operationsPart2, ...operationsPart3],
  sharedFrames: [
    {
      name: "error",
      audience: "any",
      kind: "error",
      schemaRef: "common.schema.json#/$defs/errorEnvelope",
    },
    {
      name: "rfc9421HeaderContext",
      audience: "host",
      schemaRef: "common.schema.json#/$defs/rfc9421HeaderContext",
    },
    {
      name: "signedReplyHeaderContext",
      audience: "host",
      schemaRef: "common.schema.json#/$defs/signedReplyHeaderContext",
    },
    {
      name: "localBurnAttestation",
      audience: "host",
      kind: "local-burn-attestation",
      schemaRef: "effects.schema.json#/$defs/localBurnAttestation",
    },
    {
      name: "runtimeFenceProof",
      audience: "host",
      kind: "runtime-fence",
      schemaRef: "effects.schema.json#/$defs/runtimeFenceProof",
    },
    {
      name: "destinationFencedProof",
      audience: "host",
      kind: "destination-fenced-guarantee",
      schemaRef: "effects.schema.json#/$defs/destinationFencedProof",
    },
    {
      name: "reviewReplyArtifactContent",
      audience: "local",
      schemaRef: "worker.schema.json#/$defs/reviewReplyArtifactContent",
    },
    {
      name: "prDraftArtifactContent",
      audience: "local",
      schemaRef: "worker.schema.json#/$defs/prDraftArtifactContent",
    },
    {
      name: "followupVerdictArtifactContent",
      audience: "local",
      schemaRef: "worker.schema.json#/$defs/followupVerdictArtifactContent",
    },
    {
      name: "trackerUpdateArtifactContent",
      audience: "local",
      schemaRef: "worker.schema.json#/$defs/trackerUpdateArtifactContent",
    },
    {
      name: "workerSnapshotFile",
      audience: "local",
      schemaRef: "worker.schema.json#/$defs/workerSnapshotFile",
    },
  ],
};
