// Scope: a person's own login at each owner of the repositories they may read,
// as `viewer.hello` tells their page.
import { Type } from "typebox";

export const reviewLogins = Type.Array(
  Type.Object(
    {
      source: Type.Ref("common.schema.json#/$defs/subjectId"),
      id: Type.Ref("common.schema.json#/$defs/subjectId"),
      owners: Type.Array(Type.String({ pattern: "^[a-z0-9._-]{1,198}$" }), {
        minItems: 1,
        maxItems: 500,
        uniqueItems: true,
      }),
    },
    { additionalProperties: false },
  ),
  { maxItems: 500 },
);
