// Scope: the holds and stops that a viewer may release by name, in the viewer
// definitions of the hosted hub contract, declared in
// design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";
import { viewerRowAreas } from "./viewer-areas.ts";
import { viewerRowRounds } from "./viewer-rounds.ts";

/** The holds and stops aimed at the work that a row or a merge control names. */
export const namedHolds = {
  holds: Type.Optional(
    Type.Array(Type.Ref("#/$defs/workHold"), { maxItems: 20 }),
  ),
};

/** The parts of a Work row that are declared beside it. A retry and the stop of
 * an attempt name the newest `attempt` that the row shows. */
export const viewerRowParts = {
  ...viewerRowRounds,
  ...viewerRowAreas,
  ...namedHolds,
  // Only `true` is said. A row without it makes no claim.
  openedOutside: Type.Optional(Type.Literal(true)),
  readySinceMs: Type.Optional(Type.Ref("common.schema.json#/$defs/epochMs")),
  attempt: Type.Optional(Type.Ref("common.schema.json#/$defs/posSeq")),
};

export const viewerHoldParts = {
  workHold: Type.Object(
    {
      holdId: Type.Ref("common.schema.json#/$defs/subjectId"),
      kind: Type.Enum(["hold", "stop"], { type: "string" }),
      placedBy: Type.Enum(["hub", "administrator", "viewer"], {
        type: "string",
      }),
      placedAtMs: Type.Optional(Type.Ref("common.schema.json#/$defs/epochMs")),
      untilAtMs: Type.Optional(Type.Ref("common.schema.json#/$defs/epochMs")),
    },
    { additionalProperties: false },
  ),
};
