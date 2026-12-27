import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import {
  type ContractDocument,
  DOCUMENTS,
  type Registry,
  registry,
} from "../../src/contract/index.ts";
import { DefinitionCollision, merge } from "../../src/contract/portable.ts";
import { contractProblems } from "./checks.ts";
import { contractOutputs } from "./outputs.ts";
import { typeText } from "./types.ts";

/** The documents with `common` given one more definition. */
function withDefinition(name: string, schema: unknown): ContractDocument[] {
  return DOCUMENTS.map((doc) =>
    doc.file === "common.schema.json"
      ? { ...doc, definitions: { ...doc.definitions, [name]: schema as never } }
      : doc,
  );
}

const problemsWith = (
  name: string,
  schema: unknown,
  reg: Registry = registry,
) => contractProblems(withDefinition(name, schema), reg).join("\n");

test("the declarations pass every check", () => {
  expect(contractProblems(DOCUMENTS, registry)).toEqual([]);
});

describe("the generator refuses", () => {
  test("two definitions whose generated names collide", () => {
    expect(problemsWith("idtoken", Type.String({ maxLength: 1 }))).toContain(
      "collides with common.schema.json#/$defs/idToken",
    );
  });

  test("a definition that would shadow a built-in type", () => {
    expect(problemsWith("record", Type.String({ maxLength: 1 }))).toContain(
      "is reserved",
    );
  });

  test("fields that collide or break the naming rule", () => {
    const text = problemsWith(
      "probe",
      Type.Object(
        {
          workId: Type.String({ maxLength: 1 }),
          work_id: Type.String({ maxLength: 1 }),
        },
        { additionalProperties: false },
      ),
    );
    expect(text).toContain('field "work_id" is not lower camel case');
    expect(text).toContain('fields "workId" and "work_id" collide');
  });

  test("an object that admits unknown keys", () => {
    expect(
      problemsWith("probe", Type.Object({ a: Type.String({ maxLength: 1 }) })),
    ).toContain("admits unknown keys");
  });

  test("an integer that can overflow", () => {
    expect(problemsWith("probe", Type.Integer())).toContain("integer overflow");
    expect(
      problemsWith("probe", Type.Integer({ minimum: 0, maximum: 2 ** 60 })),
    ).toContain("leave the safe integer range");
  });

  test("conversion, codecs, refinements and JavaScript-only types", () => {
    expect(
      problemsWith("probe", Type.String({ maxLength: 1, default: "a" })),
    ).toContain('keyword "default" is not portable');
    const codec = Type.Codec(Type.String({ maxLength: 9 }))
      .Decode((v) => Number(v))
      .Encode((v) => String(v));
    expect(problemsWith("probe", codec)).toContain(
      '"~codec" is a TypeBox-only marker',
    );
    expect(
      problemsWith(
        "probe",
        Type.Refine(Type.String({ maxLength: 9 }), (v) => v !== ""),
      ),
    ).toContain('"~refine" is a TypeBox-only marker');
    expect(problemsWith("probe", Type.BigInt())).toContain(
      'type "bigint" is not portable',
    );
  });

  test("a reference that resolves nowhere or to another file's definition", () => {
    expect(problemsWith("probe", Type.Ref("#/$defs/missing"))).toContain(
      "resolves to no definition",
    );
    const misdirected = DOCUMENTS.map((doc) =>
      doc.file === "identity.schema.json"
        ? {
            ...doc,
            definitions: {
              ...doc.definitions,
              probe: Type.Ref("#/$defs/idToken"),
            },
          }
        : doc,
    );
    expect(contractProblems(misdirected, registry).join("\n")).toContain(
      'identity.schema.json#/$defs/probe: $ref "#/$defs/idToken" resolves to no definition',
    );
  });

  test("a definition named like a generated module's own export", () => {
    expect(problemsWith("check", Type.String({ maxLength: 1 }))).toContain(
      "generated name Check is reserved",
    );
  });

  test("fields outside a closed object and schemas that admit anything", () => {
    const loose = Type.Unsafe({
      properties: { n: Type.Integer({ minimum: 0, maximum: 9 }) },
    });
    expect(problemsWith("probe", loose)).toContain(
      'fields without type "object" are not checked as a closed object',
    );
    expect(problemsWith("probe", Type.Unsafe({ oneOf: [loose] }))).toContain(
      'fields without type "object" are not checked as a closed object',
    );
    const open = Type.Object(
      { a: Type.Unknown() },
      { additionalProperties: false },
    );
    expect(problemsWith("probe", open)).toContain(
      "declares no type, so it admits any value",
    );
  });

  test("a list without the schema of its items", () => {
    expect(
      problemsWith("probe", Type.Unsafe({ type: "array", maxItems: 2 })),
    ).toContain("an array must declare the schema of its items");
  });

  test("a message kind that breaks the naming rule, nested ones included", () => {
    const [first, ...rest] = registry.operations;
    if (first === undefined) throw new Error("the registry is empty");
    const bad = {
      ...registry,
      operations: [
        {
          ...first,
          feedEvents: [
            {
              kind: "Pr_Changed",
              schemaRef: "common.schema.json#/$defs/idToken",
            },
          ],
        },
        ...rest,
      ],
    };
    expect(contractProblems(DOCUMENTS, bad).join("\n")).toContain(
      'feedEvents/0/kind: kind "Pr_Changed" is not dot-separated lowercase words',
    );
  });

  test("a key constraint outside the portable subset", () => {
    expect(
      problemsWith("probe", {
        type: "object",
        additionalProperties: { type: "string", maxLength: 1 },
        propertyNames: { pattern: "^a$", format: "uuid" },
      }),
    ).toContain('probe/propertyNames: keyword "format" is not portable');
  });

  test("a literal past 2^53", () => {
    expect(problemsWith("probe", { const: 2 ** 60 })).toContain("is past 2^53");
    expect(problemsWith("probe", { enum: [1, 2 ** 60] })).toContain(
      "probe/enum: 1152921504606847000 is past 2^53",
    );
  });

  test("a keyword value out of shape", () => {
    expect(
      problemsWith("probe", {
        type: "object",
        additionalProperties: null,
      }),
    ).toContain("probe/additionalProperties: must be false or a schema");
    expect(
      problemsWith("probe", {
        type: "array",
        maxItems: -1,
        items: { type: "string", maxLength: 1 },
      }),
    ).toContain("probe/maxItems: must be a nonnegative integer");
    expect(
      problemsWith("probe", {
        type: "object",
        properties: { a: 5 },
        additionalProperties: false,
      }),
    ).toContain("probe/properties/a: must be a schema");
  });

  test("a refinement of a field the object does not declare", () => {
    expect(
      problemsWith("probe", {
        type: "object",
        additionalProperties: false,
        properties: { a: { type: "string", maxLength: 1 } },
        oneOf: [{ properties: { typo: { type: "integer" } } }],
      }),
    ).toContain("probe/oneOf/0/properties/typo: refines a field");
  });

  test("a registry whose version or message kinds are wrong", () => {
    const first = registry.operations[0];
    if (first === undefined) throw new Error("the registry is empty");
    const { requestSchemaRef: _ref, ...bare } = first;
    const noRef = {
      ...registry,
      version: 0.5,
      operations: [
        { ...bare, requestKind: "a.b" },
        ...registry.operations.slice(1),
      ],
    };
    const text = contractProblems(DOCUMENTS, noRef).join("\n");
    expect(text).toContain(
      "registry.json#/version: 0.5 is not a positive integer",
    );
    expect(text).toContain("requestKind has no requestSchemaRef");
    const ref = registry.operations.find(
      (op) => op.requestKind !== undefined && op.requestSchemaRef !== undefined,
    );
    if (ref === undefined) throw new Error("no operation names a request kind");
    const renamed = {
      ...registry,
      operations: registry.operations.map((op) =>
        op === ref ? { ...op, requestKind: "other.kind" } : op,
      ),
    };
    expect(contractProblems(DOCUMENTS, renamed).join("\n")).toMatch(
      /requestKind "other.kind" differs from the kind/,
    );
  });

  test("an operation registered twice", () => {
    const first = registry.operations[0];
    if (first === undefined) throw new Error("the registry is empty");
    const twice = { ...registry, operations: [...registry.operations, first] };
    expect(contractProblems(DOCUMENTS, twice).join("\n")).toContain(
      `operation ${first.opId} is registered twice`,
    );
  });

  test("a kind that disagrees with the schema it names, in every paired role", () => {
    const operation = registry.operations.find(
      (op) => (op.alternateReplies?.length ?? 0) > 0,
    );
    if (operation === undefined)
      throw new Error("no operation names an alternate reply");
    const alternate = {
      ...registry,
      operations: registry.operations.map((op) =>
        op === operation
          ? {
              ...op,
              alternateReplies: (op.alternateReplies ?? []).map((reply, i) =>
                i === 0 ? { ...reply, kind: "other.kind" } : reply,
              ),
            }
          : op,
      ),
    };
    expect(contractProblems(DOCUMENTS, alternate).join("\n")).toContain(
      'alternateReplies/0: kind "other.kind" differs from the kind',
    );
    const bareAlternate = {
      ...registry,
      operations: registry.operations.map((op) =>
        op === operation
          ? {
              ...op,
              alternateReplies: [{ kind: "other.kind" }] as never,
            }
          : op,
      ),
    };
    expect(contractProblems(DOCUMENTS, bareAlternate).join("\n")).toContain(
      "alternateReplies/0: kind has no schemaRef",
    );

    const withEvent = registry.operations.find(
      (op) => (op.feedEvents?.length ?? 0) > 0,
    );
    if (withEvent === undefined)
      throw new Error("no operation names a feed event");
    const event = {
      ...registry,
      operations: registry.operations.map((op) =>
        op === withEvent
          ? {
              ...op,
              feedEvents: (op.feedEvents ?? []).map((item, i) =>
                i === 0 ? { ...item, kind: "other.kind" } : item,
              ),
            }
          : op,
      ),
    };
    expect(contractProblems(DOCUMENTS, event).join("\n")).toContain(
      'feedEvents/0: kind "other.kind" differs from the kind',
    );

    const frame = registry.sharedFrames.find((f) => f.kind !== undefined);
    if (frame === undefined) throw new Error("no shared frame fixes a kind");
    const frameIndex = registry.sharedFrames.indexOf(frame);
    const shared = {
      ...registry,
      sharedFrames: registry.sharedFrames.map((f) =>
        f === frame ? { ...f, kind: "other.kind" } : f,
      ),
    };
    expect(contractProblems(DOCUMENTS, shared).join("\n")).toContain(
      `sharedFrames/${frameIndex}: kind "other.kind" differs from the kind`,
    );
  });

  test("a reply kind, a sub-operation's kinds and listed kinds without their schema", () => {
    const withSub = registry.operations.find((op) =>
      (op.subOperations ?? []).some(
        (sub) => sub.requestKind !== undefined && sub.replyKind !== undefined,
      ),
    );
    if (withSub === undefined || withSub.replyKind === undefined)
      throw new Error("no operation with a reply names a paired sub-operation");
    const subIndex = (withSub.subOperations ?? []).findIndex(
      (sub) => sub.requestKind !== undefined && sub.replyKind !== undefined,
    );
    const changed = (change: Partial<typeof withSub>) =>
      contractProblems(DOCUMENTS, {
        ...registry,
        operations: registry.operations.map((op) =>
          op === withSub ? { ...op, ...change } : op,
        ),
      }).join("\n");
    const subs = (change: object) =>
      (withSub.subOperations ?? []).map((sub, i) =>
        i === subIndex ? { ...sub, ...change } : sub,
      );
    const { replySchemaRef: _reply, ...noReplyRef } = withSub;
    const sub = `subOperations/${subIndex}`;

    expect(changed({ replyKind: "other.kind" })).toMatch(
      /replyKind "other.kind" differs from the kind/,
    );
    expect(
      contractProblems(DOCUMENTS, {
        ...registry,
        operations: registry.operations.map((op) =>
          op === withSub ? noReplyRef : op,
        ),
      }).join("\n"),
    ).toContain("replyKind has no replySchemaRef");
    expect(
      changed({ subOperations: subs({ requestKind: "other.kind" }) }),
    ).toContain(`${sub}: requestKind "other.kind" differs from the kind`);
    expect(
      changed({ subOperations: subs({ replyKind: "other.kind" }) }),
    ).toContain(`${sub}: replyKind "other.kind" differs from the kind`);
    expect(
      changed({ subOperations: subs({ requestSchemaRef: undefined }) }),
    ).toContain(`${sub}: requestKind has no requestSchemaRef`);

    const withEvent = registry.operations.find(
      (op) => (op.feedEvents?.length ?? 0) > 0,
    );
    if (withEvent === undefined)
      throw new Error("no operation names a feed event");
    const bareEvent = {
      ...registry,
      operations: registry.operations.map((op) =>
        op === withEvent
          ? { ...op, feedEvents: [{ kind: "other.kind" }] as never }
          : op,
      ),
    };
    expect(contractProblems(DOCUMENTS, bareEvent).join("\n")).toContain(
      "feedEvents/0: kind has no schemaRef",
    );

    const frameIndex = registry.sharedFrames.findIndex(
      (f) => f.kind !== undefined,
    );
    if (frameIndex < 0) throw new Error("no shared frame fixes a kind");
    const bareFrame = {
      ...registry,
      sharedFrames: registry.sharedFrames.map((f, i) =>
        i === frameIndex ? ({ ...f, schemaRef: undefined } as never) : f,
      ),
    };
    expect(contractProblems(DOCUMENTS, bareFrame).join("\n")).toContain(
      `sharedFrames/${frameIndex}: kind has no schemaRef`,
    );
  });

  test("a chapter lists other messages that reuse the request or reply schema", () => {
    const text = contractOutputs(DOCUMENTS, registry).get(
      "contract/chapters/identity.md",
    );
    if (text === undefined) throw new Error("no identity chapter");
    const row = text
      .split("\n")
      .find((line) => line.startsWith("| OP-ID-13 |"));
    expect(row).toBeDefined();
    expect(row).toContain("`POST /feed/tokens/refresh` reply");
  });

  test("two parts of one document declaring the same name", () => {
    const part = { idToken: Type.String({ maxLength: 1 }) };
    expect(() => merge([part, part])).toThrow(DefinitionCollision);
  });
});

describe("generated types", () => {
  test("keep omitted and null apart, and a map's keys open", () => {
    const text = typeText({
      type: "object",
      additionalProperties: false,
      required: ["state"],
      properties: {
        state: { type: "string" },
        assignee: { oneOf: [{ type: "string" }, { type: "null" }] },
        labels: { type: "object", additionalProperties: { type: "integer" } },
      },
    });
    expect(text).toContain("state: string;");
    expect(text).toContain("assignee?: (string | null);");
    expect(text).toContain("labels?: { [key: string]: number };");
  });
});
