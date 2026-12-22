// Scope: the merge check's verdict and findings, the common definitions that
// both a worker's answer and the dashboard's merge state carry.
import { Type } from "typebox";

export const commonMerge = {
  mergeCheckVerdict: Type.Enum(["pass", "block", "unsure"], {
    type: "string",
  }),
  mergeCheckFinding: Type.Object(
    {
      severity: Type.Enum(["must-fix", "note"], { type: "string" }),
      title: Type.String({ minLength: 1, maxLength: 160 }),
      detail: Type.String({ minLength: 1, maxLength: 1024 }),
      path: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      line: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000000 })),
    },
    { additionalProperties: false },
  ),
};
