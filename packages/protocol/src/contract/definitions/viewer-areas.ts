// Scope: the change areas of a Work row's pull request in the viewer
// definitions of the hosted hub contract, declared in
// design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";
import { OneOf } from "../portable.ts";

const LINES = { minimum: 0, maximum: Number.MAX_SAFE_INTEGER };

/** The change areas that a Work row may carry. */
export const viewerRowAreas = {
  changeAreas: Type.Optional(Type.Ref("#/$defs/rowChangeAreas")),
};

export const viewerAreaParts = {
  rowAreaLines: Type.Object(
    {
      area: Type.String({ minLength: 1, maxLength: 128 }),
      additions: Type.Integer(LINES),
      deletions: Type.Integer(LINES),
      highRisk: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  // The facts of one head: counted areas, or why there are none. Unknown is
  // never zero areas, so it carries no counts.
  rowChangeAreas: OneOf([
    Type.Object(
      {
        headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        state: Type.Literal("known"),
        revision: Type.Ref("common.schema.json#/$defs/gitSha40"),
        areas: Type.Array(Type.Ref("#/$defs/rowAreaLines"), { maxItems: 256 }),
        highRiskAdditions: Type.Integer(LINES),
        highRiskDeletions: Type.Integer(LINES),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        state: Type.Literal("unknown"),
        reason: Type.Enum(
          [
            "no-declaration",
            "invalid-declaration",
            "declaration-unread",
            "files-unread",
          ],
          { type: "string" },
        ),
      },
      { additionalProperties: false },
    ),
  ]),
};
