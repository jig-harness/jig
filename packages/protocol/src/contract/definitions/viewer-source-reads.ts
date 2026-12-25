import { Type } from "typebox";
import { OneOf } from "../portable.ts";

const count = (minimum: number) =>
  Type.Integer({ minimum, maximum: Number.MAX_SAFE_INTEGER });

/** How the reads of each source are, one entry for a kind of source and a
 * repository. `source` is open: another tracker names its own kind. */
export const sourceReads = Type.Optional(
  Type.Array(
    Type.Object(
      {
        source: Type.String({ pattern: "^[a-z][a-z0-9]{0,63}$" }),
        name: Type.String({ minLength: 1, maxLength: 256 }),
        state: OneOf([
          Type.Literal("ok"),
          Type.Literal("waiting"),
          Type.Literal("failing"),
          Type.Literal("refused"),
        ]),
        readAtMs: Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
        reason: Type.Ref("common.schema.json#/$defs/nullableString"),
        deliveries: Type.Optional(
          Type.Object(
            { count: count(1), averageMs: count(0), slowestMs: count(0) },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    { maxItems: 64 },
  ),
);
