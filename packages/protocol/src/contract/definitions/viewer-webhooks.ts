import { Type } from "typebox";
import { OneOf } from "../portable.ts";

export const webhookRefusals = Type.Optional(
  Type.Object(
    {
      total: Type.Integer({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
      }),
      groups: Type.Array(
        Type.Object(
          {
            source: OneOf([
              Type.Literal("github"),
              Type.Literal("linear"),
              Type.Literal("unknown"),
            ]),
            event: Type.String({
              pattern: "^[A-Za-z][A-Za-z0-9_]{0,63}$",
            }),
            check: OneOf(
              [
                "http",
                "route",
                "size",
                "signature",
                "body",
                "shape",
                "scope",
                "busy",
                "deadline",
                "sender-left",
                "other",
              ].map((check) => Type.Literal(check)),
            ),
            code: Type.String({ pattern: "^[a-z][a-z-]{0,63}$" }),
            status: Type.Integer({ minimum: 100, maximum: 599 }),
            count: Type.Integer({
              minimum: 1,
              maximum: Number.MAX_SAFE_INTEGER,
            }),
            lastAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
        { maxItems: 32 },
      ),
    },
    { additionalProperties: false },
  ),
);
