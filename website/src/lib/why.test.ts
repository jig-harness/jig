import { describe, expect, test } from "bun:test";
import { CROWDS, waiting } from "./why.ts";

/** The piles of each number of agents: straight to a person, and with Jig. */
const piles = CROWDS.map(({ agents }) => ({
  direct: waiting("direct", agents),
  jig: waiting("jig", agents),
}));

describe("the piles on Why Jig show what the texts under them say", () => {
  test("one agent leaves nothing waiting", () => {
    expect(piles[0]).toEqual({ direct: 0, jig: 0 });
  });
  test("with four agents only the unchecked changes pile up", () => {
    expect(piles[1]?.direct).toBeGreaterThan(0);
    expect(piles[1]?.jig).toBe(0);
  });
  test("with eight agents both pile up, and Jig's pile is the smaller", () => {
    expect(piles[2]?.jig).toBeGreaterThan(0);
    expect(piles[2]?.direct).toBeGreaterThan(piles[2]?.jig ?? 0);
  });
});
