// Scope: one call beside the frozen Hub 1.0 contract, with one request and one
// reply, served to tokens on `feed` and to nothing else.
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

export interface TokenCall<Name extends string, Method extends string> {
  readonly name: Name;
  readonly method: Method;
  readonly path: string;
  readonly idempotencyClass: "read-idempotent" | "keyed-replay";
}

export function tokenCall<
  const Name extends string,
  const Method extends string,
  Asked,
  Answer,
>(
  { name, method, path, idempotencyClass }: TokenCall<Name, Method>,
  asked: ShapeReader<Asked>,
  answer: ShapeReader<Answer>,
) {
  const request = closed({
    kind: literal(name),
    v: literal(1),
    id,
    payload: asked,
  });
  const reply = closed({
    kind: literal(name),
    v: literal(1),
    id,
    replyTo: id,
    payload: answer,
  });
  return {
    name,
    opIds: [],
    endpoints: [{ method, path, listener: "feed", direction: "client-to-hub" }],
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
