// Scope: the record of a question for a person, in the common definitions of
// the hosted hub contract, declared in
// design/hub-protocol/schemas/common.schema.json. The hub checks what a schema
// cannot say of it (packages/hub/src/core/question.ts).
import { Type } from "typebox";
import { OneOf } from "../portable.ts";

export const commonDecision = {
  parkedDecision: Type.Object(
    {
      schema: Type.Literal("parked-decision/v1"),
      class: Type.String({ minLength: 1, maxLength: 8192 }),
      call: Type.Object(
        {
          id: Type.String({
            minLength: 1,
            maxLength: 8,
            pattern: "^[A-Za-z0-9]+$",
          }),
          question: Type.String({ minLength: 1, maxLength: 8192 }),
          options: Type.Array(
            Type.Object(
              {
                id: Type.String({
                  minLength: 1,
                  maxLength: 8,
                  pattern: "^[A-Za-z0-9]+$",
                }),
                name: Type.String({ minLength: 1, maxLength: 8192 }),
                summary: Type.String({ minLength: 1, maxLength: 8192 }),
                pay: Type.Array(
                  Type.String({ minLength: 1, maxLength: 8192 }),
                  { minItems: 1, maxItems: 8192 },
                ),
                tag: Type.Optional(
                  Type.String({ minLength: 1, maxLength: 8192 }),
                ),
                keep: Type.Optional(
                  Type.Array(Type.String({ minLength: 1, maxLength: 8192 }), {
                    maxItems: 8192,
                  }),
                ),
                rightWhen: Type.Optional(
                  Type.String({ minLength: 1, maxLength: 8192 }),
                ),
                obligation: Type.Optional(
                  Type.String({ minLength: 1, maxLength: 8192 }),
                ),
                next: Type.Optional(
                  OneOf([
                    Type.Literal("pass"),
                    Type.Literal("hold"),
                    Type.Literal("person"),
                  ]),
                ),
                reversible: Type.Optional(Type.Boolean()),
              },
              { additionalProperties: false },
            ),
            { minItems: 2, maxItems: 8192 },
          ),
          recommended: Type.String({
            minLength: 1,
            maxLength: 8,
            pattern: "^[A-Za-z0-9]+$",
          }),
          why: Type.String({ minLength: 1, maxLength: 8192 }),
        },
        { additionalProperties: false },
      ),
      steps: Type.Array(Type.String({ minLength: 1, maxLength: 8192 }), {
        maxItems: 8192,
      }),
      alreadyDone: Type.String({ minLength: 1, maxLength: 8192 }),
      facts: Type.Optional(
        Type.Array(
          Type.Object(
            {
              text: Type.String({ minLength: 1, maxLength: 8192 }),
              source: Type.String({ minLength: 1, maxLength: 8192 }),
            },
            { additionalProperties: false },
          ),
          { maxItems: 8192 },
        ),
      ),
      interplay: Type.Optional(
        Type.Array(
          Type.Object(
            {
              from: Type.String({ minLength: 1, maxLength: 8192 }),
              to: Type.String({ minLength: 1, maxLength: 8192 }),
              text: Type.String({ minLength: 1, maxLength: 8192 }),
            },
            { additionalProperties: false },
          ),
          { maxItems: 8192 },
        ),
      ),
      sheet: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
    },
    { additionalProperties: false },
  ),
  answeredQuestion: Type.Object(
    {
      question: Type.Ref("#/$defs/parkedDecision"),
      questionDigest: Type.Ref("#/$defs/sha256Digest"),
      decidedBy: Type.Literal("person"),
      withinOrder: Type.Literal(true),
      option: Type.String({
        minLength: 1,
        maxLength: 8,
        pattern: "^[A-Za-z0-9]+$",
      }),
      note: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
      answeredAtMs: Type.Ref("#/$defs/epochMs"),
    },
    { additionalProperties: false },
  ),
};
