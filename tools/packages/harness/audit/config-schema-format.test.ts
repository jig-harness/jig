/**
 * The configuration schema's own shape: how one field entry is parsed and how a
 * configuration is checked against it, whatever fields the schema lists.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  checkConfig,
  loadSchema,
  parseSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

const schema = loadSchema();

describe("the schema's own format", () => {
  const withField = (entry: Record<string, unknown>) => ({
    version: 1,
    strict: [],
    refused: {},
    fields: { "a.b": { read_by: ["x"], ...entry } },
  });
  test("each declared reader has an entry point", () => {
    const repoRoot = join(import.meta.dir, "../../../..");
    const plugin = join(repoRoot, "plugin");
    const harness = join(repoRoot, "packages/harness/src/main.ts");
    const readers: Readonly<Record<string, string>> = {
      gc: harness,
      dispatch: harness,
      hub: join(repoRoot, "packages/hub/src/main.ts"),
      evidence: join(plugin, "shared/evidence.ts"),
      "jig-gates": join(repoRoot, "scripts/dispatch-gates.ts"),
    };
    const readerFile = (skill: string) =>
      readers[skill] ?? join(plugin, "skills", skill, "SKILL.md");
    for (const f of schema.fields)
      for (const skill of f.read_by)
        expect([f.path, skill, existsSync(readerFile(skill))]).toEqual([
          f.path,
          skill,
          true,
        ]);
  });
  test("a field names its readers, or the release that last read it", () => {
    const parse = (entry: Record<string, unknown>) => () =>
      parseSchema(withField({ type: "string", ...entry }));
    const retired = { read_by: [], retired_reader: "v1.2.0" };
    expect(parse(retired)).not.toThrow();
    expect(parse({ read_by: [] })).toThrow("read_by must name the skills");
    expect(parse({ ...retired, read_by: ["x"] })).toThrow("must be empty");
    expect(parse({ ...retired, retired_reader: "main" })).toThrow(
      "retired_reader must be a release",
    );
    const found = (value: unknown) =>
      checkConfig({ a: { b: value } }, parse(retired)()).map((f) => f.id);
    expect(found("set")).toEqual(["no-effect:a.b"]);
    expect(found(null)).toEqual(["null:a.b"]);
  });
  test("a list nested in a list or map has its entries typed", () => {
    const errors = checkConfig(
      {
        do_item: { gates: [{ labels: [1], paths: ["a"], skill: "s" }] },
        resolve_conflicts: { generated: [{ paths: [42], command: "x" }] },
      },
      schema,
    ).filter((f) => f.severity === "error");
    expect(errors.map((f) => f.id)).toEqual([
      "type:do_item.gates",
      "type:resolve_conflicts.generated",
    ]);
    expect(
      checkConfig({ do_item: { scouts: { a: ["x", {}] } } }, schema).map(
        (f) => f.id,
      ),
    ).toEqual(["type:do_item.scouts"]);
  });
  test("nullable, distinct and nonempty are true or false", () => {
    for (const key of ["nullable", "distinct", "nonempty"])
      expect(() =>
        parseSchema(
          withField({ type: "list", items: "string", [key]: "false" }),
        ),
      ).toThrow(`${key} must be true or false`);
    expect(() =>
      parseSchema(withField({ type: "list", items: { type: "list" } })),
    ).toThrow("a list needs items");
  });
  test("a pattern constrains only a text type, at any depth", () => {
    for (const type of ["integer", "boolean", "enum", "list", "map", "any"])
      expect(() =>
        parseSchema(
          withField({ type, values: ["a"], items: "string", pattern: "^1$" }),
        ),
      ).toThrow("pattern applies only to string, command and path");
    for (const type of ["integer", "boolean", "list", "map", "any"])
      expect(() =>
        parseSchema(
          withField({
            type: "list",
            items: { type, items: "string", pattern: "^1$" },
          }),
        ),
      ).toThrow("a list needs items");
    const nested = parseSchema(
      withField({ type: "list", items: { type: "path", pattern: "^1$" } }),
    );
    expect(checkConfig({ a: { b: ["1"] } }, nested)).toEqual([]);
    expect(checkConfig({ a: { b: ["2"] } }, nested).map((f) => f.id)).toEqual([
      "type:a.b",
    ]);
  });
  test("a nested enum lists its values, and only an enum does", () => {
    expect(() =>
      parseSchema(withField({ type: "list", items: { type: "enum" } })),
    ).toThrow("a list needs items");
    expect(() =>
      parseSchema(
        withField({ type: "list", items: { type: "string", values: ["a"] } }),
      ),
    ).toThrow("a list needs items");
    const nested = parseSchema(
      withField({ type: "list", items: { type: "enum", values: ["a"] } }),
    );
    expect(checkConfig({ a: { b: ["a"] } }, nested)).toEqual([]);
    expect(checkConfig({ a: { b: ["z"] } }, nested).map((f) => f.id)).toEqual([
      "type:a.b",
    ]);
  });
  test("a nested one_of accepts one alternative and rejects malformed alternatives", () => {
    expect(() =>
      parseSchema(
        withField({ type: "list", items: { one_of: ["string", "wat"] } }),
      ),
    ).toThrow("a list needs items");
    const nested = parseSchema(
      withField({
        type: "list",
        items: { one_of: [{ type: "string", pattern: "^x$" }, "integer"] },
      }),
    );
    expect(checkConfig({ a: { b: ["x", 0] } }, nested)).toEqual([]);
    expect(checkConfig({ a: { b: ["y"] } }, nested).map((f) => f.id)).toEqual([
      "type:a.b",
    ]);
  });
  test("a number takes a fraction within its bounds", () => {
    const rate = parseSchema(withField({ type: "number", min: 0, max: 1 }));
    expect(checkConfig({ a: { b: 0.25 } }, rate)).toEqual([]);
    for (const bad of [1.5, -0.1, "0.5", Number.NaN])
      expect(
        checkConfig({ a: { b: bad } }, rate).map((f) => f.message),
      ).toEqual([expect.stringContaining("must be a number ≥ 0 and ≤ 1")]);
  });

  test.each([{ type: "string", min: 0 }, "integer"])(
    "rejects items on a non-list field (%j)",
    (items) => {
      expect(() => parseSchema(withField({ type: "string", items }))).toThrow(
        "config schema: a.b: items belong to a list field",
      );
    },
  );

  const incompatibleBounds = [
    ["min", "string"],
    ["max", "string"],
    ["min", "map"],
    ["max", "map"],
  ] as const;
  test.each(incompatibleBounds)("rejects %s on a %s field", (bound, type) => {
    expect(() => parseSchema(withField({ type, [bound]: 0 }))).toThrow(
      `config schema: a.b: ${bound} applies only to integer and number`,
    );
  });

  test.each(incompatibleBounds)(
    "rejects %s on a nested %s type",
    (bound, type) => {
      expect(() =>
        parseSchema(
          withField({ type: "map", values_type: { type, [bound]: 0 } }),
        ),
      ).toThrow("config schema: a.b: values_type must be a type");
    },
  );

  test("a nested integer enforces its bounds", () => {
    const bounded = parseSchema(
      withField({
        type: "map",
        values_type: { type: "integer", min: 1, max: 2 },
      }),
    );
    expect(checkConfig({ a: { b: { x: 1, y: 2 } } }, bounded)).toEqual([]);
    for (const x of [0, 3])
      expect(
        checkConfig({ a: { b: { x } } }, bounded).map((f) => f.id),
      ).toEqual(["type:a.b"]);
  });

  test("a default is a value the field accepts", () => {
    expect(() =>
      parseSchema(withField({ type: "enum", values: ["a"], default: "b" })),
    ).toThrow("default must be a value the field accepts");
    expect(
      parseSchema(withField({ type: "integer", min: 1, default: 1 })).fields[0]
        ?.default,
    ).toBe(1);
  });

  test("a retired section is noted once, not refused or called unknown", () => {
    const retiring = parseSchema({
      ...withField({ type: "string" }),
      retired: { old: "nothing reads it" },
    });
    expect(
      checkConfig({ old: { anything: 1 }, a: { b: "x" } }, retiring),
    ).toEqual([
      {
        id: "retired:old",
        severity: "info",
        message: "old no longer has an effect: nothing reads it",
      },
    ]);
    expect(() =>
      parseSchema({ ...withField({ type: "string" }), retired: { old: 1 } }),
    ).toThrow("retired must map a section to a message");
    for (const retired of [{ a: "x" }, { "a.b": "x" }])
      expect(() =>
        parseSchema({ ...withField({ type: "string" }), retired }),
      ).toThrow("which the schema also declares");
  });

  test("dispatch and worker duration patterns accept day units up to 24d and reject 25d/0d where positive", () => {
    const okFindings = checkConfig(
      {
        dispatch: {
          stalled_after: "1d",
          red_base_window: "2d",
          blocked_after: "1d",
          pickup_within: "2d",
          pickup_deadline: "1d",
          followup_within: "3d",
          followup_stale_after: "24d",
          notices_linger: "0d",
          renotify_after: "7d",
          adopt: { within: "7d" },
          overlap: { quiet_after: "14d", bound_patience: "2d" },
        },
      },
      schema,
    );
    expect(okFindings.filter((f) => f.severity === "error")).toEqual([]);
    const badFindings = checkConfig(
      {
        dispatch: {
          stalled_after: "0d",
          overlap: { quiet_after: "25d", bound_patience: "0d" },
          adopt: { within: "25d" },
          notices_linger: "25d",
        },
      },
      schema,
    );
    const badIds = badFindings
      .filter((f) => f.severity === "error")
      .map((f) => f.id)
      .sort();
    expect(badIds).toEqual([
      "type:dispatch.adopt.within",
      "type:dispatch.notices_linger",
      "type:dispatch.overlap.bound_patience",
      "type:dispatch.overlap.quiet_after",
      "type:dispatch.stalled_after",
    ]);
    const patienceFindings = checkConfig(
      {
        dispatch: { overlap: { patience: { high: "0d", low: "25d" } } },
      },
      schema,
    );
    expect(
      patienceFindings
        .filter((f) => f.severity === "error")
        .map((f) => f.id)
        .sort(),
    ).toEqual(["type:dispatch.overlap.patience"]);
    for (const name of ["workers.default_timeout", "workers.ttl"]) {
      const pattern = schema.machineFields?.find(
        (f) => f.path === name,
      )?.pattern;
      expect(pattern).toBeDefined();
      if (pattern === undefined) continue;
      const re = new RegExp(pattern);
      expect(re.test("7d")).toBe(true);
      expect(re.test("24d")).toBe(true);
      expect(re.test("0d")).toBe(false);
      expect(re.test("25d")).toBe(false);
    }
  });
});
