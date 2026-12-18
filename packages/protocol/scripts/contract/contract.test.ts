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

  test("an operation registered twice", () => {
    const first = registry.operations[0];
    if (first === undefined) throw new Error("the registry is empty");
    const twice = { ...registry, operations: [...registry.operations, first] };
    expect(contractProblems(DOCUMENTS, twice).join("\n")).toContain(
      `operation ${first.opId} is registered twice`,
    );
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
