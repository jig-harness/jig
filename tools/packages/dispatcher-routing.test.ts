import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "../../packages/dispatcher/src/host/config.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";

const runner = (name: string, fields: Partial<Runner> = {}): Runner => ({
  name,
  kind: "claude",
  model: "claude-sonnet",
  procedure: "do-item",
  minutes: 45,
  slots: 4,
  ...fields,
});

test("routing skips runners outside the stage or pickup tier and explains why", () => {
  const seats = openSeats(
    {
      runners: [
        runner("simple", { stages: ["pickup"], tiers: ["simple"] }),
        runner("frontier", { stages: ["pickup"], tiers: ["complex"] }),
        runner("repair", { stages: ["repair"] }),
      ],
      limit: 8,
    },
    () => true,
    () => undefined,
  );
  const repair = seats.take(undefined, { stage: "repair" });
  expect(repair?.runner().name).toBe("repair");
  expect(repair?.reason()).toContain("simple does not serve repair");
  const pickup = seats.take(undefined, { stage: "pickup", tier: "complex" });
  expect(pickup?.runner().name).toBe("frontier");
  expect(pickup?.reason()).toContain("simple does not serve complex pickups");
  expect(
    seats.take("simple", { stage: "pickup", tier: "complex" }),
  ).toBeUndefined();
});

test("a stage cap frees a slot for a different stage and clears when the agent ends", () => {
  const seats = openSeats(
    { runners: [runner("frontier", { stageCaps: { repair: 2 } })], limit: 6 },
    () => true,
    () => undefined,
  );
  const repair = () => seats.take(undefined, { stage: "repair" });
  const first = repair();
  expect(first).toBeDefined();
  expect(repair()).toBeDefined();
  expect(repair()).toBeUndefined();
  expect(seats.take(undefined, { stage: "pickup" })?.runner().name).toBe(
    "frontier",
  );
  first?.agentEnded();
  expect(repair()).toBeDefined();
});

test("a 100/25/0 weighted replay survives a restart and spreads 100 launches", () => {
  const state = mkdtempSync(join(tmpdir(), "jig-runner-routing-"));
  try {
    const config = {
      runners: [
        runner("a", { weight: 100 }),
        runner("b", { weight: 25 }),
        runner("c", { weight: 0 }),
      ],
      limit: 1,
    };
    const open = (file?: string) =>
      openSeats(
        config,
        () => true,
        () => undefined,
        file,
      );
    const replay = (seats: ReturnType<typeof open>, count: number) =>
      Array.from({ length: count }, () => {
        const seat = seats.take(undefined, { stage: "pickup" });
        if (!seat) throw new Error("expected a runner");
        seat.started();
        seat.leave();
        return seat.runner().name;
      });
    const file = join(state, "turns.json");
    const names = [...replay(open(file), 43), ...replay(open(file), 57)];
    expect(names).toEqual(replay(open(), 100));
    expect(names.filter((name) => name === "a").length).toBeGreaterThanOrEqual(
      79,
    );
    expect(names.filter((name) => name === "a").length).toBeLessThanOrEqual(81);
    expect(names).not.toContain("c");
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
