import { Type } from "typebox";

const id = Type.Ref("common.schema.json#/$defs/idToken");
const subject = Type.Ref("common.schema.json#/$defs/subjectId");
const time = Type.Ref("common.schema.json#/$defs/epochMs");
const seq = Type.Ref("common.schema.json#/$defs/posSeq");
const digest = Type.Ref("common.schema.json#/$defs/sha256Digest");
const closed = { additionalProperties: false };

export const viewerPublication = {
  publicationShowRequest: Type.Object(
    {
      kind: Type.Literal("work.publication.show"),
      v: Type.Literal(1),
      id,
      payload: Type.Object({ workId: subject }, closed),
    },
    closed,
  ),
  publicationShowReply: Type.Object(
    {
      kind: Type.Literal("work.publication.status"),
      v: Type.Literal(1),
      id,
      replyTo: id,
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          serverTimeMs: time,
          grantRevision: seq,
          grantExpiresAtMs: time,
          preview: Type.Optional(
            Type.Ref("common.schema.json#/$defs/publicationPreview"),
          ),
          attempt: Type.Optional(seq),
          occurrenceId: Type.Optional(subject),
          canApprove: Type.Boolean(),
          canWithdraw: Type.Boolean(),
          roundInputs: Type.Optional(
            Type.Array(Type.String({ maxLength: 256 }), { maxItems: 114 }),
          ),
          roundMoved: Type.Optional(Type.Boolean()),
          decision: Type.Optional(
            Type.Object(
              {
                actor: subject,
                recordedAtMs: time,
                expiresAtMs: time,
                state: Type.Enum(["approved", "withdrawn", "expired"], {
                  type: "string",
                }),
              },
              closed,
            ),
          ),
        },
        closed,
      ),
    },
    closed,
  ),
  publicationDecideRequest: Type.Object(
    {
      kind: Type.Literal("work.publication.decide"),
      v: Type.Literal(1),
      id,
      payload: Type.Object(
        {
          workId: subject,
          attempt: seq,
          digest,
          expectedOccurrenceId: Type.Optional(subject),
          idempotencyKey: subject,
          action: Type.Enum(["approve", "withdraw"], { type: "string" }),
          protectedFilesRead: Type.Optional(Type.Boolean()),
        },
        closed,
      ),
    },
    closed,
  ),
};
