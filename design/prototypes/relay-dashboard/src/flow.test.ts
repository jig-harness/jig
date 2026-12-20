import { test, expect } from "bun:test";
import { route } from "./model";
import { automatic, start, change, line, type Board } from "./flow";

test("the state query preserves Relay's issue selection", () => {
  expect(route("#merge/83?state=checking").selected).toBe(83);
});
test("a check can stop, fail or send, and only GitHub can confirm", () => {
  const begin = start("unchecked");
  const checking = change(begin, 83, "request");
  expect(checking[83].phase).toBe("checking");
  const stopped = change(checking, 83, "cancel");
  expect(change(stopped, 83, "pass")).toEqual(stopped);
  expect(change(checking, 83, "fail")[83].phase).toBe("findings");
  const sent = change(checking, 83, "pass");
  expect(sent[83].phase).toBe("unknown");
  expect(change(sent, 83, "cancel")).toEqual(sent);
  expect(change(sent, 83, "github")[83].phase).toBe("merged");
});
test("protected files need a separate acknowledgement and holds block requests", () => {
  for (const scenario of ["protected", "restricted", "hold"] as const) {
    const board = start(scenario);
    expect(change(board, 83, "request")).toEqual(board);
    expect(change(board, 83, "enable")).toEqual(board);
  }
  expect(change(start("protected"), 83, "acknowledge")[83].phase).toBe(
    "unknown",
  );
});
test("an uncertain answer blocks its branch until confirmation", () => {
  let b: Board = start("queue");
  expect(line(b, 83)).toEqual([83, 88, 42]);
  b = change(b, 83, "pass");
  expect(change(b, 88, "pass")).toEqual(b);
  b = change(b, 83, "github");
  expect(line(b, 88)).toEqual([88, 42]);
  expect(b[88].phase).toBe("checking");
  const cancelled = change(b, 88, "cancel");
  expect(cancelled[88]).toMatchObject({ phase: "protected", protected: true });
  expect(cancelled[42].phase).toBe("checking");
});
test("auto-merge stays visible until sending, including while checking", () => {
  const b = start("queue");
  expect(automatic(b[83])).toBe(true);
  expect(automatic(b[88])).toBe(true);
  expect(automatic(change(b, 83, "pass")[83])).toBe(false);
  expect(automatic(change(b, 88, "cancel")[88])).toBe(false);
});
test("the dependency must merge before the switch can start its check", () => {
  let b = change(start("waiting"), 83, "enable");
  expect(change(b, 83, "clear")).toEqual(b);
  b = change(b, 90, "clear");
  b = change(b, 90, "pass");
  b = change(b, 90, "github");
  expect(change(b, 83, "clear")[83].phase).toBe("checking");
});
test("a new commit invalidates confirmation even for protected files", () => {
  const moved = change(start("protected"), 83, "move");
  expect(change(moved, 83, "enable")).toEqual(moved);
  expect(change(moved, 83, "acknowledge")).toEqual(moved);
});
test("rechecks restore each sibling's prior protection state", () => {
  const rechecking = start("merged");
  expect(change(rechecking, 88, "pass")[88]).toMatchObject({
    phase: "protected",
    protected: true,
  });
  expect(change(rechecking, 42, "pass")[42]).toMatchObject({
    phase: "ready",
    protected: false,
  });
});
