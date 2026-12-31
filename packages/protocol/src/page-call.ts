// Scope: how a call is described that only a person's own signed-in page makes.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  closed,
  IDENTIFIER_PATTERN,
  literal,
  type ReadShape,
  type ShapeReader,
  text,
} from "./rolling-upgrade/shape.ts";

const id = text(IDENTIFIER_PATTERN);

/** One call that only a person's own page makes, on both of its listeners. */
export function pageCall<const Name extends string, Asked, Answer>(
  name: Name,
  path: string,
  idempotencyClass: RouteBinding["idempotencyClass"],
  asked: ShapeReader<Asked>,
  answered: ShapeReader<Answer>,
) {
  const envelope = { kind: literal(name), v: literal(1), id };
  const request = closed({ ...envelope, payload: asked });
  const reply = closed({ ...envelope, replyTo: id, payload: answered });
  return {
    name,
    opIds: [],
    endpoints: (["feed", "auth"] as const).map((listener) => ({
      method: "POST",
      path,
      listener,
      direction: "client-to-hub",
    })),
    version: 1,
    idempotencyClass,
    request: {
      kind: name,
      check: (value: unknown): value is ReadShape<typeof request> =>
        request(value, name).ok,
      schema: request.schema,
    },
    replies: [
      {
        kind: name,
        check: (value: unknown): value is ReadShape<typeof reply> =>
          reply(value, name).ok,
        schema: reply.schema,
      },
    ],
    deliveries: [],
  } as const satisfies RouteBinding;
}
