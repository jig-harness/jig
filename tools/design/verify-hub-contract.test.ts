import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { contractProblems } from "../../packages/protocol/scripts/contract/checks.ts";
import { typeText } from "../../packages/protocol/scripts/contract/types.ts";
import {
  type ContractDocument,
  DOCUMENTS,
  type Registry,
  registry,
} from "../../packages/protocol/src/contract/index.ts";
import {
  DefinitionCollision,
  merge,
} from "../../packages/protocol/src/contract/portable.ts";
import {
  type ContractReport,
  fixtures,
  judges,
  samples,
  verifyHubContract,
} from "./verify-hub-contract.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const INPUT_SET = "design/hub-protocol/contract-inputs.json";

const emptyReport = (): ContractReport => ({
  failures: [],
  counts: {
    definitions: 0,
    fixtures: 0,
    valid: 0,
    hostile: 0,
    opaque: 0,
    synthesized: 0,
  },
  timings: {},
});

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

describe("the portable contract against the frozen inputs", () => {
  test("the declarations reproduce the frozen contract and both validators agree", async () => {
    const report = await verifyHubContract(ROOT);
    expect(report.failures).toEqual([]);
    const frozen = DOCUMENTS.reduce((n, doc) => {
      const file = join(ROOT, "design/hub-protocol/schemas", doc.file);
      return (
        n + Object.keys(JSON.parse(readFileSync(file, "utf8")).$defs).length
      );
    }, 0);
    expect(report.counts.definitions).toBe(frozen);
    expect(report.counts.valid).toBeGreaterThanOrEqual(frozen);
    expect(report.counts.hostile).toBeGreaterThan(report.counts.valid);
    expect(report.counts.opaque).toBeGreaterThan(0);
  }, 60_000);

  test("the input set digests the schemas the declarations reproduce", () => {
    const set = JSON.parse(readFileSync(join(ROOT, INPUT_SET), "utf8")) as {
      inputs: { path: string }[];
    };
    expect(set.inputs.map((i) => i.path)).toContain(
      "design/hub-protocol/schemas",
    );
  });

  test("a declaration that drifts from the frozen schema fails", async () => {
    const drifted = DOCUMENTS.map((doc) =>
      doc.file === "common.schema.json"
        ? {
            ...doc,
            definitions: {
              ...doc.definitions,
              idToken: Type.String({
                minLength: 1,
                maxLength: 64,
                pattern: "^[A-Za-z0-9._-]+$",
              }),
            },
          }
        : doc,
    );
    const report = await verifyHubContract(ROOT, drifted);
    expect(report.failures).toContain(
      "common.schema.json#/$defs/idToken: the declaration does not reproduce the frozen schema",
    );
  }, 60_000);
});

describe("the generator refuses", () => {
  test("two definitions whose generated names collide", () => {
    expect(problemsWith("idtoken", Type.String({ maxLength: 1 }))).toContain(
      "collides with common.schema.json#/$defs/idToken",
    );
  });

  test("a definition that would shadow a built-in type", () => {
    expect(problemsWith("record", Type.String({ maxLength: 1 }))).toContain(
      "shadows a built-in",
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

describe("the old and new comparison catches a wrong validator", () => {
  test("one that coerces, overflows, admits unknown keys or changes the value", async () => {
    const setup = await verifyHubContract(ROOT);
    expect(setup.failures).toEqual([]);
    const report = emptyReport();
    const j = await judges(ROOT, DOCUMENTS, report.failures);
    const harvested = new Map<string, unknown[]>();
    fixtures(ROOT, j, harvested, report.failures);
    expect(report.failures).toEqual([]);
    const accept = () => true;
    j.fresh.set("epochMs", accept);
    j.fresh.set("hostLeaveRequest", accept);
    const envelope = j.fresh.get("errorEnvelope");
    if (envelope === undefined) throw new Error("no errorEnvelope validator");
    // A reader that drops a map key it does not know.
    j.fresh.set("errorEnvelope", (value) => {
      const details = (value as { payload?: { details?: unknown } } | null)
        ?.payload?.details;
      if (typeof details === "object" && details !== null)
        delete (details as Record<string, unknown>).aB;
      return envelope(value);
    });
    samples(j, harvested, report);
    const text = report.failures.join("\n");
    expect(text).toContain(
      "epochMs : integer sent as a string: old refuses, new accepts",
    );
    expect(text).toContain(
      "epochMs : 2^53 (integer overflow): old refuses, new accepts",
    );
    expect(text).toMatch(
      /hostLeaveRequest \/: unknown key \w+ beside \w+: old refuses, new accepts/,
    );
    expect(text).toContain("errorEnvelope /payload/details: opaque keys");
    expect(text).toContain("validation changed the value");
  }, 60_000);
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
