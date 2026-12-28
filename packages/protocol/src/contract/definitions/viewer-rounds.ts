// Scope: the review and repair rounds in the viewer definitions of the hosted
// hub contract, declared in design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";
import { OneOf } from "../portable.ts";

/** The rounds that a Work row may carry. */
export const viewerRowRounds = {
  repairRounds: Type.Optional(
    Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  reviewRounds: Type.Optional(Type.Ref("#/$defs/rowReviewRounds")),
};

export const viewerRoundParts = {
  // A measured count, or why there is none, as `work.rounds` tells them apart.
  roundCount: OneOf([
    Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    Type.Enum(["absent", "withheld", "withdrawn"], { type: "string" }),
  ]),
  rowReviewRounds: Type.Object(
    {
      count: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      keptFromMs: Type.Optional(Type.Ref("common.schema.json#/$defs/epochMs")),
      newComments: Type.Array(Type.Ref("#/$defs/roundCount"), {
        minItems: 1,
        maxItems: 20,
      }),
      openComments: Type.Optional(
        Type.Array(Type.Ref("#/$defs/roundCount"), {
          minItems: 1,
          maxItems: 20,
        }),
      ),
      comments: Type.Ref("#/$defs/roundCount"),
      partial: Type.Optional(Type.Literal(true)),
      openThreads: Type.Ref("#/$defs/roundCount"),
      openThreadsRound: Type.Optional(
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      ),
    },
    { additionalProperties: false },
  ),
};
