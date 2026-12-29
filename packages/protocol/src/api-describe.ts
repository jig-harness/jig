// Scope: the call that describes every call a token can make (`api.describe`).
// Outside the frozen Hub 1.0 contract, so an older Hub answers 404. The
// description is generated from the contract (scripts/contract/api-description.ts).
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  closed,
  described,
  IDENTIFIER_PATTERN,
  literal,
  type ReadShape,
  text,
} from "./rolling-upgrade/shape.ts";

export const API_DESCRIBE_PATH = "/feed/api";
const KIND = "api.describe";
const id = text(IDENTIFIER_PATTERN);

const openApi = described<Readonly<Record<string, unknown>>>(
  (value, at) =>
    typeof value === "object" &&
    value !== null &&
    "openapi" in value &&
    value.openapi === "3.1.0"
      ? { ok: true, value: value as Readonly<Record<string, unknown>> }
      : { ok: false, at },
  () => ({
    type: "object",
    required: ["openapi"],
    properties: { openapi: { const: "3.1.0" } },
  }),
);

const REQUEST = closed({
  kind: literal(KIND),
  v: literal(1),
  id,
  payload: closed({}),
});
export type ApiDescribeRequest = ReadShape<typeof REQUEST>;

const REPLY = closed({
  kind: literal(KIND),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({ description: openApi }),
});
export type ApiDescribeReply = ReadShape<typeof REPLY>;

export const API_DESCRIBE_ROUTE = {
  name: KIND,
  opIds: [],
  endpoints: [
    {
      method: "POST",
      path: API_DESCRIBE_PATH,
      listener: "feed",
      direction: "client-to-hub",
    },
  ],
  version: 1,
  idempotencyClass: "read-idempotent",
  request: {
    kind: KIND,
    check: (value) => REQUEST(value, KIND).ok,
    schema: REQUEST.schema,
  },
  replies: [
    {
      kind: KIND,
      check: (value) => REPLY(value, KIND).ok,
      schema: REPLY.schema,
    },
  ],
  deliveries: [],
} as const satisfies RouteBinding;
