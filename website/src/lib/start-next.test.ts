import { expect, test } from "bun:test";
import { outcomeOf, type Situation } from "./start-next.ts";

const ready: Situation = {
  label: true,
  blocked: false,
  held: false,
  room: true,
};

test("an issue starts only when nothing keeps it back", () => {
  expect(outcomeOf(ready)).toBe("starts");
  expect(outcomeOf({ ...ready, label: false })).toBe("leaves");
  expect(outcomeOf({ ...ready, held: true })).toBe("held");
  expect(outcomeOf({ ...ready, blocked: true })).toBe("blocked");
  expect(outcomeOf({ ...ready, room: false })).toBe("room");
});

test("the reason a person can act on comes before the missing room", () => {
  expect(outcomeOf({ ...ready, blocked: true, room: false })).toBe("blocked");
  expect(outcomeOf({ ...ready, held: true, blocked: true })).toBe("held");
  expect(
    outcomeOf({ label: false, held: true, blocked: true, room: false }),
  ).toBe("leaves");
});
