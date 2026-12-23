/** The `plan_epic.scope` fields of the audit's configuration schema agree with the values the planner reads. */
import { describe, expect, it } from "bun:test";
import {
  planEpicSettings,
  SCOPE_CANDIDATES,
  SCOPE_DESTINATIONS,
  SCOPE_FOLLOW_UP_TYPES,
  SCOPE_SIGNS,
} from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import {
  checkConfig,
  loadSchema,
  parseSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

const schema = loadSchema();
const field = (path: string) => schema.fields.find((f) => f.path === path);

const withField = (entry: Record<string, unknown>) => ({
  version: 1,
  strict: [],
  refused: {},
  fields: { "a.b": { read_by: ["audit"], ...entry } },
});

describe("plan_epic.scope in the configuration schema", () => {
  it("lists the values the planner accepts", () => {
    expect(field("plan_epic.scope.candidates")?.values).toEqual([
      ...SCOPE_CANDIDATES,
    ]);
    expect(field("plan_epic.scope.destination")?.values).toEqual([
      ...SCOPE_DESTINATIONS,
    ]);
    expect(field("plan_epic.scope.signs")?.values).toEqual([...SCOPE_SIGNS]);
    expect(field("plan_epic.scope.follow_up_type")?.one_of).toEqual([
      { type: "enum", values: [...SCOPE_FOLLOW_UP_TYPES] },
      { type: "map", values_type: "string" },
    ]);
  });

  it("matches planEpicSettings for explicit follow_up_type values including blank keys and null", () => {
    const check = (value: unknown) =>
      checkConfig({ plan_epic: { scope: { follow_up_type: value } } }, schema);
    const parse = (value: unknown) =>
      planEpicSettings({ plan_epic: { scope: { follow_up_type: value } } });

    for (const valid of ["chosen", { Feature: "Chore" }]) {
      expect(check(valid)).toEqual([]);
      expect(() => parse(valid)).not.toThrow();
    }
    for (const invalid of [
      "other",
      { "": "Chore" },
      { "   ": "Chore" },
      { Feature: "   " },
      null,
    ]) {
      expect(check(invalid).some((f) => f.severity === "error")).toBe(true);
      expect(() => parse(invalid)).toThrow();
    }
  });
});

describe("field-level one_of in parseSchema", () => {
  it("validates union defaults and shares one nullability rule", () => {
    expect(() =>
      parseSchema(withField({ one_of: ["integer", "boolean"], default: "x" })),
    ).toThrow("default must be a value the field accepts");
    expect(() =>
      parseSchema(withField({ one_of: ["integer", "boolean"], default: null })),
    ).toThrow("default must be a value the field accepts");
    expect(() =>
      parseSchema(
        withField({
          one_of: [{ type: "string", nullable: true }, "integer"],
        }),
      ),
    ).toThrow("nullable belongs on the one_of field, not an alternative");

    const nullable = parseSchema(
      withField({
        one_of: ["integer", "boolean"],
        nullable: true,
        default: null,
      }),
    );
    expect(checkConfig({ a: { b: null } }, nullable)).toEqual([]);
  });

  it("rejects type-specific outer options and config-fit-dispatched alternatives on a union field", () => {
    for (const option of [
      { keys: ["known"] },
      { values_type: "string" },
      { values: ["a"] },
      { nonempty: true },
      { distinct: true },
      { allow_empty: true },
    ])
      expect(() =>
        parseSchema(withField({ one_of: ["string", "integer"], ...option })),
      ).toThrow(/does not apply to a one_of field/);

    for (const alt of ["command", "path", "list"])
      expect(() =>
        parseSchema(withField({ one_of: [alt, "boolean"] })),
      ).toThrow(`one_of cannot include ${alt} on a field`);
  });
});
