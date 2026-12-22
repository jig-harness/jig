// Scope: the names that viewers read and release holds and stops by.
import { expect, test } from "bun:test";
import { holdIdOf } from "../work-id.ts";

test("a refused result's hold keeps its Inbox item's ID, and only the Hub's does", () => {
  expect(holdIdOf("refused:op-1", "hub")).toBe("refused:op-1");
  expect(holdIdOf("refused:op-1", "operator")).toMatch(/^hold:[0-9a-f]{32}$/);
});

test("a name repeats nothing of a request ID and is never that of another", () => {
  const name = holdIdOf("alice:incident-123", "operator");
  expect(name).toMatch(/^hold:[0-9a-f]{32}$/);
  expect(holdIdOf(name, "operator")).not.toBe(name);
  expect(holdIdOf(`refused:${"x".repeat(200)}`, "hub")).toMatch(/^hold:/);
});
