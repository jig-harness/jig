import { Value } from "typebox/value";
import { Elysia, ParseError, setupTypebox } from "elysia";
import { Poll, Part } from "./contract";

setupTypebox();
export const viewer = new Elysia({ normalize: false }).post(
  "/feed/changes",
  {
    body: Poll,
    response: Part,
    parse: async ({ request }) => {
      const data = await request.json();
      if (!Value.Check(Poll, data)) throw new ParseError();
      return data;
    },
  },
  ({ body }) => {
    const last = body.partIndex === 2;
    return {
      batchId: "split",
      batchPart: last ? 2 : 1,
      batchTotal: 2,
      cursor: last ? "b" : null,
      updates: last ? [] : ["new"],
      removals: last ? ["old"] : [],
      inboxUpdates: last ? ["message"] : [],
      healthDelta: last ? "ready" : "checking",
    };
  },
);
