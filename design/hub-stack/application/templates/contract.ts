import { Type } from "typebox";
const closed = { additionalProperties: false };
export const Poll = Type.Object(
  {
    cursor: Type.String(),
    batchId: Type.Optional(Type.String()),
    partIndex: Type.Optional(Type.Integer()),
  },
  closed,
);
export const Part = Type.Object(
  {
    batchId: Type.String(),
    batchPart: Type.Integer(),
    batchTotal: Type.Integer(),
    cursor: Type.Union([Type.Null(), Type.String()]),
    updates: Type.Array(Type.String()),
    removals: Type.Array(Type.String()),
    inboxUpdates: Type.Array(Type.String()),
    healthDelta: Type.String(),
  },
  closed,
);
