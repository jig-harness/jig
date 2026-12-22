// Scope: a person's answer to a question that an agent asked through the hub,
// in the viewer definitions of the hosted hub contract, declared in
// design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";

const closed = { additionalProperties: false };

export const viewerAnswer = {
  workAnswerRequest: Type.Object(
    {
      kind: Type.Literal("work.answer"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          expectedOccurrenceId: Type.Ref("common.schema.json#/$defs/subjectId"),
          questionDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          option: Type.String({
            minLength: 1,
            maxLength: 8,
            pattern: "^[A-Za-z0-9]+$",
          }),
          note: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
        },
        closed,
      ),
    },
    closed,
  ),
};
