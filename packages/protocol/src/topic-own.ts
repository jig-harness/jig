// Scope: `topic.own` (POST /feed/topics/own), by which a signed-in person's page
// lists that person's own topics, to name some of them for an agent's token. No
// token makes this call, and nobody's topics but the caller's are in a reply.
// Outside the frozen Hub 1.0 contract, so an older Hub answers 404.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const TOPIC_OWN_PATH = "/feed/topics/own";
/** The most topics in a reply, the last changed first. */
export const MAX_OWN_TOPICS = 100;
/** The most topics that a person names for one token, as the contract has it. */
export const MAX_NAMED_TOPICS = 50;
export const MAX_OWN_TOPICS_BYTES = 262_144;

const id = text(IDENTIFIER_PATTERN);

const REQUEST = closed({
  kind: literal("topic.own"),
  v: literal(1),
  id,
  payload: closed({}),
});
export type OwnTopicsRequest = ReadShape<typeof REQUEST>;

const REPLY = closed({
  kind: literal("topic.own"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    topics: listOf(
      closed({
        topicId: id,
        /** Null where it was erased. */
        title: nullable(boundedString(0, 256)),
        changedAtMs: safeInt(0),
      }),
      0,
      MAX_OWN_TOPICS,
    ),
    /** Whether the person has more topics than stand here. */
    more: bool,
  }),
});
export type OwnTopicsReply = ReadShape<typeof REPLY>;
export type OwnTopics = OwnTopicsReply["payload"];

export const TOPIC_OWN_ROUTE = {
  name: "topic.own",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: TOPIC_OWN_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  request: {
    kind: "topic.own",
    check: (value: unknown): value is OwnTopicsRequest =>
      REQUEST(value, "topic.own").ok,
    schema: REQUEST.schema,
  },
  replies: [
    {
      kind: "topic.own",
      check: (value: unknown): value is OwnTopicsReply =>
        REPLY(value, "topic.own").ok,
      schema: REPLY.schema,
    },
  ],
  deliveries: [],
} as const satisfies RouteBinding;
