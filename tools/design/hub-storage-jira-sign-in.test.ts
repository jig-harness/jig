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

async function startHub(
  f: ReturnType<typeof recoveryFixture>,
  clock: ReturnType<typeof createScriptedClock>,
) {
  const started = await startOutbound(f, clock);
  const registry = breakerRegistry({
    registries: [],
    checkpointKeys: [],
    jira: {
      tokenFile: "/run/secrets/jira",
      webhookSecretFiles: [],
      callsPerHour: 100,
      cloudId: "11111111-2222-4333-8444-555555555555",
      site: "https://example.atlassian.net",
      projects: [],
    },
  });
  const verdicts: string[] = [];
  const standing = jiraStanding({
    budget: createWindowBudget({
      clock,
      trust: createTimeTrust(clock, { acceptedSkewMs: 1_000, settleMs: 0 }),
      perHour: { [JIRA_SIGN_IN_KEY]: JIRA_SIGN_IN_PER_HOUR },
      grant: recoveredBlocks({ storage: started.hub, registry, clock }),
    }),
    hasSite: true,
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
      await request();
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
  await first.request();
  const granted = grantedUnits(f.db, JIRA_SIGN_IN_KEY);
  expect(granted).toBeGreaterThan(0);
  first[Symbol.dispose]();

  using second = await startHub(f, clock);
  // What the ended process had of its block is spent.
  expect(await spendAll(second)).toBe(JIRA_SIGN_IN_PER_HOUR - granted);
  expect(grantedUnits(f.db, JIRA_SIGN_IN_KEY)).toBe(JIRA_SIGN_IN_PER_HOUR);
  await clock.advance(HOUR_MS);
  await second.request();
});

test("a sign-in that needs a person shows in one general sentence, until none does", async () => {
  using f = recoveryFixture();
  using hub = await startHub(f, createScriptedClock());
  expect(hub.health()).toEqual([]);
  expect(hub.verdicts).toEqual([]);
  hub.tell({ needsPerson: true });
  expect(hub.verdicts).toEqual(["refused"]);
  expect(hub.health()).toEqual([
    {
      source: "jira",
      name: "sign-in",
      state: "refused",
      readAtMs: null,
      reason:
        "A Jira sign-in needs a person. Its status on the Hub's machine says why.",
    },
  ]);
  hub.tell({ needsPerson: false });
  expect(hub.verdicts).toEqual(["refused", "accepted"]);
  expect(hub.health()).toEqual([]);
  for (const wrong of [{}, { needsPerson: "yes" }])
    expect(() => hub.tell(wrong)).toThrow("invalid needsPerson");
});
