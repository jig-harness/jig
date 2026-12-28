// Scope: the names that viewers read and release holds and stops by.
import { expect, test } from "bun:test";
import { holdIdOf } from "../work-id.ts";

test.each(["refused:op-1", "question:op-1"])(
  "the hold %s keeps its Inbox item's ID, and only the Hub's does",
  (requestId) => {
    expect(holdIdOf(requestId, "hub")).toBe(requestId);
    expect(holdIdOf(requestId, "operator")).toMatch(/^hold:[0-9a-f]{32}$/);
  },
);

test("a name repeats nothing of a request ID and is never that of another", () => {
  const name = holdIdOf("alice:incident-123", "operator");
  expect(name).toMatch(/^hold:[0-9a-f]{32}$/);
  expect(holdIdOf(name, "operator")).not.toBe(name);
  expect(holdIdOf(`refused:${"x".repeat(200)}`, "hub")).toMatch(/^hold:/);
});
