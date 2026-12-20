// Scope: the effects definitions of the hosted hub contract, part 2 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/effects.schema.json.
import { Type } from "typebox";
import { OneOf } from "../portable.ts";

export const effectsPart2 = {
  adminEffectResolveCommand: Type.Object(
    {
      kind: Type.Literal("admin.effect.resolve"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
            invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
            resolution: Type.Literal("operator-resolved"),
            operatorId: Type.Ref("common.schema.json#/$defs/subjectId"),
            decision: Type.Literal("applied"),
            appliedEvidence: Type.Object(
              {
                proofKind: Type.Enum(
                  [
                    "commit-sha",
                    "forge-record-id",
                    "tracker-revision",
                    "merge-sha",
                    "runtime-exit",
                  ],
                  { type: "string" },
                ),
                targetRef: Type.String({ minLength: 1, maxLength: 256 }),
                observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
              },
              { additionalProperties: false },
            ),
            externalCheckSummary: Type.String({ minLength: 1, maxLength: 512 }),
            reason: Type.String({ minLength: 1, maxLength: 512 }),
            resolvedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
            // An unconsumed reservation has no invocation to name.
            invocationId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/hex128"),
            ),
            resolution: Type.Literal("operator-resolved"),
            operatorId: Type.Ref("common.schema.json#/$defs/subjectId"),
            decision: Type.Literal("absent"),
            senderExclusionProof: Type.String({ minLength: 1, maxLength: 512 }),
            destinationExclusionProof: Type.String({
              minLength: 1,
              maxLength: 512,
            }),
            externalCheckSummary: Type.String({ minLength: 1, maxLength: 512 }),
            reason: Type.String({ minLength: 1, maxLength: 512 }),
            resolvedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
};
