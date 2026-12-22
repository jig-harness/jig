// Scope: the merge check's order and answer (OP-WORK-11), the last part of
// the TypeBox declaration of design/hub-protocol/schemas/worker.schema.json.
import { Type } from "typebox";

export const workerPart3 = {
  mergeCheckOrder: Type.Object(
    {
      kind: Type.Literal("merge.check"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
          headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
          execution: Type.Ref("#/$defs/executionSpec"),
          publicationMode: Type.Literal("proposal-only"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  mergeCheckProposedReply: Type.Object(
    {
      kind: Type.Literal("merge.check.proposed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          verdict: Type.Ref("common.schema.json#/$defs/mergeCheckVerdict"),
          summary: Type.String({ minLength: 1, maxLength: 1024 }),
          findings: Type.Array(
            Type.Ref("common.schema.json#/$defs/mergeCheckFinding"),
            { maxItems: 20 },
          ),
          reliedOn: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
            maxItems: 100,
            uniqueItems: true,
          }),
          reliedOnComplete: Type.Boolean(),
          usage: Type.Ref("#/$defs/workerUsage"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
};
