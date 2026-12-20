import { expect, test } from "bun:test";
import {
  parseAreas,
  parseBoundaryMap,
  parsePackage,
  SnapshotError,
} from "./boundaries.ts";

const map = (extra: Record<string, unknown>) =>
  JSON.stringify({
    schema: 1,
    lines: {},
    obligations: [],
    retirements: [],
    ...extra,
  });

test("a well-formed map parses; the task retirements default to none", () => {
  expect(parseBoundaryMap(map({})).taskRetirements).toEqual([]);
});

test("a malformed or missing obligations or retirements list throws, never an empty list", () => {
  for (const bad of [
    { obligations: "none" },
    { obligations: { id: "x" } },
    { retirements: null },
    { retirements: "none" },
    { taskRetirements: {} },
  ])
    expect(() => parseBoundaryMap(map(bad))).toThrow(SnapshotError);
  for (const key of ["obligations", "retirements"]) {
    const doc = JSON.parse(map({})) as Record<string, unknown>;
    delete doc[key];
    expect(() => parseBoundaryMap(JSON.stringify(doc))).toThrow(
      new RegExp(`"${key}" must be a list`),
    );
  }
});

test("a task retirement needs a package, a known task and a reason", () => {
  expect(() =>
    parseBoundaryMap(
      map({ taskRetirements: [{ package: "a", task: "nope", reason: "x" }] }),
    ),
  ).toThrow(SnapshotError);
  expect(
    parseBoundaryMap(
      map({
        taskRetirements: [
          { package: "a", task: "replay", reason: "moved away" },
        ],
      }),
    ).taskRetirements,
  ).toEqual([{ package: "a", task: "replay", reason: "moved away" }]);
});

test("a manifest that is not JSON keeps the parser's message", () => {
  expect(() => parsePackage("{ nope", "packages/x")).toThrow(
    /packages\/x\/package\.json is not JSON: .+/,
  );
});

test("a line needs a non-empty tag prefix or null", () => {
  for (const tagPrefix of ["", "   "])
    expect(() =>
      parseBoundaryMap(map({ lines: { a: { tagPrefix, packages: [] } } })),
    ).toThrow(SnapshotError);
  expect(
    parseBoundaryMap(map({ lines: { a: { tagPrefix: null, packages: [] } } }))
      .lines.a?.tagPrefix,
  ).toBeNull();
});

test("a line or area named __proto__ is kept as a key, not a prototype", () => {
  const key = "__proto__";
  const parsed = parseBoundaryMap(
    '{"schema":1,"lines":{"__proto__":{"tagPrefix":"x","packages":["@jig/a"]}},"obligations":[],"retirements":[]}',
  );
  expect(Object.keys(parsed.lines)).toContain("__proto__");
  expect(parsed.lines[key]?.tagPrefix).toBe("x");
  expect(Object.getPrototypeOf(parsed.lines)).toBe(Object.prototype);
  const areas = parseAreas(
    'areas:\n  __proto__:\n    paths: ["packages/a/**"]\n',
  );
  expect(Object.keys(areas)).toContain("__proto__");
  expect(areas[key]?.paths).toEqual(["packages/a/**"]);
  expect(Object.getPrototypeOf(areas)).toBe(Object.prototype);
});

test("a package's bundled sources are repository folders it declares, none by default", () => {
  const manifest = (extra: Record<string, unknown>) =>
    JSON.stringify({ name: "@jig/x", ...extra });
  expect(
    parsePackage(manifest({ bundledSources: ["plugin/shared"] }), "packages/x")
      .bundledSources,
  ).toEqual(["plugin/shared"]);
  expect(parsePackage(manifest({}), "packages/x").bundledSources).toEqual([]);
  expect(() =>
    parsePackage(manifest({ bundledSources: "plugin/shared" }), "packages/x"),
  ).toThrow(SnapshotError);
  expect(() =>
    parsePackage(manifest({ bundledSources: null }), "packages/x"),
  ).toThrow(SnapshotError);
  for (const path of [
    "",
    ".",
    "/plugin/shared",
    "../plugin/shared",
    "plugin/../plugin/shared",
    "plugin//shared",
    "plugin/shared/",
    "./plugin/shared",
    "plugin\\shared",
  ])
    expect(() =>
      parsePackage(manifest({ bundledSources: [path] }), "packages/x"),
    ).toThrow(SnapshotError);
});
