// Scope: the description of every call a token can make, as an OpenAPI 3.1
// document. The calls and their capabilities come from the bindings, and each
// message from the definition or the reader that checks it. A message without
// either stops the generator, so none is described by hand or left out.
import type { RouteBinding } from "../../src/contract/binding-runtime.ts";
import { SCHEMA_DIALECT } from "../../src/contract/index.ts";
import {
  BESIDE_ROUTES,
  isAgentCall,
  isTokenCall,
  TOKEN_ONLY_ROUTES,
} from "../../src/token-calls.ts";
import type { PlannedBinding } from "./bindings.ts";
import { ContractError, type Json } from "./json.ts";
import type { CompiledDocument } from "./validators.ts";

/** One call, with its messages as JSON Schemas. */
interface Described
  extends Pick<
    RouteBinding,
    "name" | "version" | "idempotencyClass" | "endpoints" | "capabilities"
  > {
  readonly request?: Json;
  readonly replies: readonly Json[];
}

const ERROR = "errorEnvelope";

/** The definitions that are asked for, with all that they refer to. */
function componentSchemas(documents: readonly CompiledDocument[]) {
  const byFile = new Map(documents.map((doc) => [doc.file, doc.definitions]));
  const schemas: Json = {};

  function rebased(value: unknown, from: string): unknown {
    if (Array.isArray(value)) return value.map((one) => rebased(one, from));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([field, child]) => [
        field,
        field === "$ref" && typeof child === "string"
          ? refer(child, from)
          : rebased(child, from),
      ]),
    );
  }

  /** Definition names are unique over all documents (scripts/contract/checks.ts). */
  function refer(ref: string, from = ""): string {
    const [file = "", name = ""] = ref.split("#/$defs/");
    const target = file || from;
    const definition = byFile.get(target)?.[name];
    if (!definition)
      throw new ContractError(`${ref} is described, but not defined`);
    if (!Object.hasOwn(schemas, name)) {
      // Named before it is filled, because it may refer to itself.
      const schema: Json = {};
      schemas[name] = schema;
      Object.assign(schema, rebased(definition, target));
    }
    return `#/components/schemas/${name}`;
  }
  return { schemas, refer };
}

function besideCall(route: RouteBinding): Described {
  const schemaOf = (message: RouteBinding["replies"][number]): Json => {
    if (!message.schema)
      throw new ContractError(`${route.name} has a message without a schema`);
    return message.schema() as Json;
  };
  const { request, replies, ...call } = route;
  return {
    ...call,
    ...(request ? { request: schemaOf(request) } : {}),
    replies: replies.map(schemaOf),
  };
}

const json = (schema: Json): Json => ({
  content: { "application/json": { schema } },
});

function operation(call: Described): Json {
  const [reply, ...others] = call.replies;
  if (!reply) throw new ContractError(`${call.name} has no reply to describe`);
  return {
    operationId: call.name,
    "x-jig-version": call.version,
    "x-jig-idempotency": call.idempotencyClass,
    /** The token holds one of these, or any token will do. */
    "x-jig-needs-one-of": call.capabilities ?? [],
    /** Only a token that its person made for an agent will do. */
    ...(isAgentCall(call) ? { "x-jig-needs-agent-token": true } : {}),
    ...(call.request
      ? { requestBody: { required: true, ...json(call.request) } }
      : {}),
    responses: {
      200: {
        description: "The answer",
        ...json(others.length ? { oneOf: call.replies } : reply),
      },
      default: {
        description: "The refusal, with its code",
        ...json({ $ref: `#/components/schemas/${ERROR}` }),
      },
    },
  };
}

export function apiDescription(
  cli: PlannedBinding,
  documents: readonly CompiledDocument[],
): Json {
  const { schemas, refer } = componentSchemas(documents);
  refer(`common.schema.json#/$defs/${ERROR}`);
  const contract = cli.routes.filter(isTokenCall).map(
    ({ request, replies, ...call }): Described => ({
      ...call,
      ...(request ? { request: { $ref: refer(request.schemaRef) } } : {}),
      replies: replies
        .filter(({ kind }) => kind !== "error")
        .map(({ schemaRef }) => ({ $ref: refer(schemaRef) })),
    }),
  );
  const beside = [
    ...Object.values(BESIDE_ROUTES),
    ...Object.values(TOKEN_ONLY_ROUTES),
  ]
    .filter(isTokenCall)
    .map(besideCall);
  const paths: Record<string, Json> = {};
  for (const call of [...contract, ...beside].toSorted((a, b) =>
    a.name < b.name ? -1 : 1,
  ))
    for (const { listener, method, path } of call.endpoints) {
      if (listener !== "feed") continue;
      const verb = method.toLowerCase();
      const at = paths[path] ?? {};
      paths[path] = at;
      if (Object.hasOwn(at, verb))
        throw new ContractError(`${method} ${path} is described twice`);
      at[verb] = operation(call);
    }
  return {
    openapi: "3.1.0",
    jsonSchemaDialect: SCHEMA_DIALECT,
    info: {
      title: "Jig Hub",
      version: "1",
      description:
        "Every call that a token can make. A token gives what it names, within what its owner may do at that moment.",
    },
    security: [{ token: [] }],
    paths,
    components: {
      securitySchemes: { token: { type: "http", scheme: "bearer" } },
      schemas,
    },
  };
}
