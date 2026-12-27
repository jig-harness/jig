import { expect, test } from "bun:test";
import { issueSourceKind, sourceKindOf } from "./source-kind.ts";

test.each([
  ["github.com", "github"],
  ["b00757f0-2480-4491-93dc-902ada43d811", "linear"],
  ["workspace", "linear"],
  ["jira.b00757f0-2480-4491-93dc-902ada43d811", "jira"],
  ["fake.site.one", "fake"],
  // Neither another host of a known tracker nor a malformed ID is guessed.
  ["github.example", "unknown"],
  ["linear.app", "unknown"],
  ["unknown.site", "unknown"],
  ["Fake.site", "unknown"],
  ["fake.", "unknown"],
  ["", "unknown"],
])("the source instance %p is of kind %p", (instance, kind) => {
  expect(sourceKindOf(instance)).toBe(kind);
});

test("only issue work has an issue's source", () => {
  expect(issueSourceKind("issue:github.com:1001:5")).toBe("github");
  expect(issueSourceKind("issue:fake.site:team:A-1")).toBe("fake");
  expect(issueSourceKind("issue:")).toBe("unknown");
  expect(issueSourceKind("pull:github.com:1001:5")).toBeUndefined();
});
