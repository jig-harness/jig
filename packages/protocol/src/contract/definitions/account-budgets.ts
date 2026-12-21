// Scope: account readings shared by host reports and viewer health.
import { Type } from "typebox";
import { BoundedCode, OneOf } from "../portable.ts";

const percent = Type.Number({ minimum: 0, maximum: 100 });

export const accountBudgetDefinitions = {
  accountBudgetName: Type.String({
    minLength: 1,
    maxLength: 48,
    pattern: "^[A-Za-z][A-Za-z0-9 -]*$",
  }),
  accountBudgetProvider: Type.Enum(
    [
      "anthropic",
      "openai",
      "google",
      "openscale",
      "melious",
      "opencode",
      "other",
    ],
    { type: "string" },
  ),
  accountBudgetWindow: Type.Object(
    {
      name: Type.Enum(["short", "weekly"], { type: "string" }),
      usedPercent: OneOf([percent, Type.Null()]),
      resetsAtMs: Type.Ref("#/$defs/nullableEpochMs"),
      reservePercent: OneOf([percent, Type.Null()]),
    },
    { additionalProperties: false },
  ),
  accountBudget: Type.Object(
    {
      name: Type.Ref("#/$defs/accountBudgetName"),
      provider: Type.Ref("#/$defs/accountBudgetProvider"),
      shared: Type.Boolean(),
      windows: Type.Array(Type.Ref("#/$defs/accountBudgetWindow"), {
        maxItems: 2,
      }),
      readAtMs: Type.Ref("#/$defs/nullableEpochMs"),
      /** Why there is no reading, when the host knows. */
      noReading: Type.Optional(BoundedCode),
      limitUntilMs: Type.Ref("#/$defs/nullableEpochMs"),
    },
    { additionalProperties: false },
  ),
};
