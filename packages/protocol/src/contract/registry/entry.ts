// Scope: the closed shape of the hosted hub contract's operation registry,
// declared once: the generator checks the registry against it, and the types
// below are its static form.
import { type Static, Type } from "typebox";

const Text = Type.String({ minLength: 1, maxLength: 200 });
const SchemaRef = Type.String({
  minLength: 1,
  maxLength: 200,
  pattern: "^[a-z]+\\.schema\\.json#/\\$defs/[A-Za-z0-9]+$",
});
const Audience = Type.Enum([
  "host",
  "feed",
  "auth",
  "webhooks",
  "local",
  "outbound",
  "internal",
]);
const Direction = Type.Enum([
  "client-to-hub",
  "hub-to-client",
  "source-to-hub",
  "hub-to-source",
  "client-to-source",
  "dispatcher-to-worker",
  "worker-to-dispatcher",
  "person-to-harness",
  "admin-cli-to-hub",
  "hub-internal",
  "retired",
]);
const IdempotencyClass = Type.Enum([
  "read-idempotent",
  "state-idempotent",
  "keyed-replay",
  "at-most-once-no-retry",
  "local-one-use-handoff",
]);
const Version = Type.Literal(1);
const KindRef = Type.Object(
  { kind: Text, schemaRef: SchemaRef },
  { additionalProperties: false },
);
const Binding = Type.Object(
  {
    route: Text,
    audience: Audience,
    direction: Direction,
    version: Version,
    mcpTool: Type.Optional(Text),
  },
  { additionalProperties: false },
);
const Messages = {
  requestKind: Type.Optional(Text),
  requestSchemaRef: Type.Optional(SchemaRef),
  replyKind: Type.Optional(Text),
  replySchemaRef: Type.Optional(SchemaRef),
};
const SubOperation = Type.Object(
  {
    route: Text,
    audience: Audience,
    direction: Direction,
    idempotencyClass: IdempotencyClass,
    ...Messages,
    bindings: Type.Optional(Type.Array(Binding, { maxItems: 16 })),
  },
  { additionalProperties: false },
);

export const OperationEntrySchema = Type.Object(
  {
    opId: Type.String({ pattern: "^OP-[A-Z]+-[0-9]{2}$" }),
    kind: Text,
    route: Text,
    audience: Audience,
    direction: Direction,
    version: Version,
    scope: Type.Enum(["cutover", "later"]),
    idempotencyClass: IdempotencyClass,
    ...Messages,
    alternateReplies: Type.Optional(Type.Array(KindRef, { maxItems: 16 })),
    feedEvents: Type.Optional(Type.Array(KindRef, { maxItems: 64 })),
    bindings: Type.Optional(Type.Array(Binding, { maxItems: 16 })),
    subOperations: Type.Optional(Type.Array(SubOperation, { maxItems: 32 })),
  },
  { additionalProperties: false },
);

export const SharedFrameSchema = Type.Object(
  {
    name: Text,
    audience: Type.Enum(["any", "host", "local"]),
    kind: Type.Optional(Text),
    schemaRef: SchemaRef,
  },
  { additionalProperties: false },
);

export type OperationEntry = Static<typeof OperationEntrySchema>;
export type SharedFrame = Static<typeof SharedFrameSchema>;

export interface Registry {
  /** The registry file's `$comment`. */
  comment: string;
  version: number;
  operations: readonly OperationEntry[];
  sharedFrames: readonly SharedFrame[];
}
