// Scope: the requests of the Jira sign-in on the Hub's recovered storage: what
// one hour grants, also across a restart, and what a person sees of it.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { recoveredBlocks } from "../../packages/hub/src/adapters/recovered-outbound.ts";
import { createWindowBudget } from "../../packages/hub/src/adapters/window-budget.ts";
import { uniqueRequestId } from "../../packages/hub/src/core/__tests__/harness.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { createTimeTrust } from "../../packages/hub/src/core/clock.ts";
import {
  JIRA_SIGN_IN_KEY,
  JIRA_SIGN_IN_PER_HOUR,
  jiraStanding,
} from "../../packages/hub/src/program/jira-standing.ts";
import { breakerRegistry } from "../../packages/hub/src/program/source-breakers.ts";
import { grantedUnits, startOutbound } from "./hub-storage-outbound-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const HOUR_MS = 3_600_000;
const SIGN_IN = {
  app: "read",
  cloudId: "11111111-2222-4333-8444-555555555555",
};

async function startHub(
  f: ReturnType<typeof recoveryFixture>,
  clock: ReturnType<typeof createScriptedClock>,
) {
  const started = await startOutbound(f, clock);
  const registry = breakerRegistry({ registries: [], checkpointKeys: [] });
  const verdicts: string[] = [];
  const standing = jiraStanding({
    budget: createWindowBudget({
      clock,
      trust: createTimeTrust(clock, { acceptedSkewMs: 1_000, settleMs: 0 }),
      perHour: { [JIRA_SIGN_IN_KEY]: JIRA_SIGN_IN_PER_HOUR },
      grant: recoveredBlocks({ storage: started.hub, registry, clock }),
    }),
    requestId: uniqueRequestId,
    onVerdict: (verdict) => verdicts.push(verdict),
  });
  return Object.assign(standing, {
    verdicts,
    [Symbol.dispose]: () => started[Symbol.dispose](),
  });
}

/** Ask until the budget refuses, and say how many it granted. */
async function spendAll({
  request,
}: Pick<ReturnType<typeof jiraStanding>, "request">) {
  for (let granted = 0; granted <= JIRA_SIGN_IN_PER_HOUR; granted += 1) {
    try {
      await request(SIGN_IN);
    } catch (error) {
      expect(error).toMatchObject({ code: "budget-exhausted" });
      return granted;
    }
  }
  return assert.fail("the hour has no end");
}

test("the renewals of one hour share a budget that a restart does not refill", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const first = await startHub(f, clock);
  await first.request(SIGN_IN);
  const granted = grantedUnits(f.db, JIRA_SIGN_IN_KEY);
  expect(granted).toBeGreaterThan(0);
  first[Symbol.dispose]();

  using second = await startHub(f, clock);
  // What the ended process had of its block is spent.
  expect(await spendAll(second)).toBe(JIRA_SIGN_IN_PER_HOUR - granted);
  expect(grantedUnits(f.db, JIRA_SIGN_IN_KEY)).toBe(JIRA_SIGN_IN_PER_HOUR);
  await clock.advance(HOUR_MS);
  await second.request(SIGN_IN);
});

test("a sign-in shows while it needs a person, and only then", async () => {
  using f = recoveryFixture();
  using hub = await startHub(f, createScriptedClock());
  const tell = (app: string, more: object) =>
    hub.tell({ ...SIGN_IN, app, ...more });
  expect(hub.health()).toEqual([]);
  tell("read", { state: "waiting", reason: "Atlassian answered 503" });
  expect(hub.health()).toEqual([]);
  tell("read", { state: "ended", since: "2026-12-01T10:20:30Z" });
  tell("write", { state: "refused", reason: "it may\u001b[31m delete" });
  expect(hub.health()).toMatchObject([
    {
      source: "jira",
      name: "read app",
      state: "refused",
      reason: expect.stringMatching(/ended .*2026-12-01T10:20Z.*consent-jira/),
    },
    { name: "write app", reason: expect.stringContaining("it may?[31m") },
  ]);
  tell("read", { state: "signed-in" });
  expect(hub.verdicts.at(-1)).toBe("refused");
  tell("write", { state: "signed-in" });
  expect(hub.verdicts.at(-1)).toBe("accepted");
  expect(hub.health()).toEqual([]);

  for (const wrong of [
    { app: "other" },
    { cloudId: "somewhere" },
    { state: "fine" },
  ])
    expect(() =>
      hub.tell({ ...SIGN_IN, state: "signed-in", ...wrong }),
    ).toThrow("invalid");
});

test("no more than sixteen sign-ins are kept", async () => {
  using f = recoveryFixture();
  using hub = await startHub(f, createScriptedClock());
  const tell = (number: number) =>
    hub.tell({
      ...SIGN_IN,
      cloudId: `11111111-2222-4333-8444-${String(number).padStart(12, "0")}`,
      state: "refused",
    });
  for (let number = 0; number < 16; number += 1) tell(number);
  expect(() => tell(16)).toThrow("too many");
  tell(3);
  expect(hub.health()).toHaveLength(16);
});
