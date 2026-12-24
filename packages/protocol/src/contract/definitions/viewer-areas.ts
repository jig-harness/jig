// Scope: the change areas of a Work row's pull request in the viewer
// definitions of the hosted hub contract, declared in
// design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";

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
  // The facts of one head. `unknown` with a reason is never zero areas.
  rowChangeAreas: Type.Object(
    {
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      state: Type.Enum(["known", "unknown"], { type: "string" }),
      reason: Type.Optional(
        Type.Enum(
          [
            "no-declaration",
            "invalid-declaration",
            "declaration-unread",
            "files-unread",
          ],
          { type: "string" },
        ),
      ),
      revision: Type.Optional(Type.Ref("common.schema.json#/$defs/gitSha40")),
      areas: Type.Optional(
        Type.Array(Type.Ref("#/$defs/rowAreaLines"), { maxItems: 256 }),
      ),
      highRiskAdditions: Type.Optional(Type.Integer(LINES)),
      highRiskDeletions: Type.Optional(Type.Integer(LINES)),
    },
    { additionalProperties: false },
  ),
};
