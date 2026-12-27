// Scope: Work listed by one machine's ended attempts in the viewer definitions
// of the hosted hub contract, declared in
// design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";

/** The optional `work.list` filters a Hub names in its hello. */
export const workFilters = Type.Optional(
  Type.Array(Type.Enum(["endedOn"], { type: "string" }), {
    minItems: 1,
    maxItems: 8,
  }),
);

/** The items whose attempts ended on one machine in the Hub's last 24 hours
 * with this outcome. Only a Hub whose hello names it reads it. */
export const endedOn = Type.Optional(
  Type.Object(
    {
      hostId: Type.Ref("common.schema.json#/$defs/hex128"),
      outcome: Type.Enum(["completed", "failed", "aborted"], {
        type: "string",
      }),
    },
    { additionalProperties: false },
  ),
);

/** For an `endedOn` filter: the attempts on the listed items, and the items.
 * Partial when some of that machine's attempts are not shown. */
export const endedAttempts = Type.Optional(
  Type.Object(
    {
      attempts: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      items: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      partial: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
);
