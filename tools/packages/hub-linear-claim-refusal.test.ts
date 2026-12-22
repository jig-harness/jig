// Scope: a Linear pickup attempt whose agent refuses the work for any reason
// gives the issue back with its reason, unless a person changed it; a budget
// refusal still returns the runner's budget.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ClaimWorld,
  openClaimWorld,
  released,
} from "./hub-linear-claim-world.ts";
import { VIEWER_A } from "./hub-linear-e2e-fixture.ts";

const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
const REVIEW = { id: "st-review", name: "In Review", type: "started" } as const;

const until = async (seen: () => boolean) => {
  for (const end = Date.now() + 20_000; !seen(); await sleep(5))
    if (Date.now() > end) throw new Error("It did not happen in time");
};

const logged = (world: ClaimWorld, name: string) =>
  world.host.events.some(({ event }) => event === name);

test("an agent that refuses for another reason gives the state and assignee back and says why", async () => {
  await using world = await openClaimWorld(
    {},
    { code: "dependency-unavailable", reason: "tests need a database" },
  );
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 2,
    assignUpdates: 2,
    commentCreates: 1,
  });
  const comment = world.issue.comments.at(-1)?.body ?? "";
  expect(comment).toContain("dependency-unavailable");
  expect(comment).toContain("tests need a database");
}, 40_000);

test("a state that a person changed during a refused attempt stays", async () => {
  const gateDir = mkdtempSync(join(tmpdir(), "jig-refusal-gate-"));
  const gateFile = join(gateDir, "open");
  try {
    await using world = await openClaimWorld(
      {},
      {
        code: "dependency-unavailable",
        reason: "tests need a database",
        gateFile,
      },
    );
    const taken = await world.host.start();
    await until(() => world.host.agentRan());
    Object.assign(world.issue, {
      state: REVIEW,
      updatedAt: "2026-12-20T11:00:00.000Z",
    });
    await world.announceAndRead();
    writeFileSync(gateFile, "");
    await taken.ended;
    expect(world.issue.state).toEqual(REVIEW);
    expect(world.issue.assignee?.id).toBe(VIEWER_A.id);
    expect(logged(world, "claim-left")).toBe(true);
    expect(world.issue.comments.at(-1)?.body).toContain(
      "tests need a database",
    );
  } finally {
    rmSync(gateDir, { recursive: true, force: true });
  }
}, 40_000);

test("a budget refusal still gives the state and assignee back and returns the runner budget", async () => {
  await using world = await openClaimWorld(
    {},
    {
      code: "budget-exhausted",
      reason: "the usage limit was reached while the agent ran",
    },
  );
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  expect(released(world)).toMatchObject({ reason: "runner-budget-exhausted" });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
  expect(world.linear.mutations.commentCreates).toBe(0);
}, 40_000);
