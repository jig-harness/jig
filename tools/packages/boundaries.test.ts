import { expect, test } from "bun:test";
import { parseBoundaryMap, parsePackage, SnapshotError } from "./boundaries.ts";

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
