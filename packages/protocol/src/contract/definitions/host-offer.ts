// Scope: the three target shapes the Hub can offer to a dispatcher.
import { Type } from "typebox";
import { OneOf } from "../portable.ts";

export const workOfferTarget = OneOf([
  Type.Object(
    {
      targetKind: Type.Literal("pickup"),
      itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
      subjects: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
          minItems: 1,
          maxItems: 50,
        }),
      ),
      baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      testPostgres: Type.Optional(
        Type.Ref("common.schema.json#/$defs/testPostgres"),
      ),
      idleFill: Type.Optional(
        Type.Object(
          {
            assignee: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]{0,38}$" }),
            readyLabel: Type.String({ minLength: 1, maxLength: 64 }),
            bugOnly: Type.Optional(Type.Literal(true)),
            assignmentRevision: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
          },
          { additionalProperties: false },
        ),
      ),
      // Offers recorded by earlier Hubs have only the commit.
      baseBranch: Type.Optional(
        Type.Ref("common.schema.json#/$defs/branchName"),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      targetKind: Type.Literal("pr-branch"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
      branch: Type.Ref("common.schema.json#/$defs/branchName"),
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      // Offers recorded by earlier Hubs have only the commit.
      baseBranch: Type.Optional(
        Type.Ref("common.schema.json#/$defs/branchName"),
      ),
      failedCheckCount: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 64 }),
      ),
      // An owner handed the pull request over, so another line named its
      // branch. Sent only to a host that asks for such work in its feed.
      takenOver: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      targetKind: Type.Literal("followup"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
      mergeSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      // Offers recorded by earlier Hubs have only the commit.
      baseBranch: Type.Optional(
        Type.Ref("common.schema.json#/$defs/branchName"),
      ),
      owedArms: Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
        minItems: 1,
        maxItems: 16,
      }),
      // The originating item for an outside tracker or a taken-over pull.
      issueWorkId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/subjectId"),
      ),
      clearStateLabels: Type.Optional(Type.Literal(true)),
      pickupLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      takenOver: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
]);
