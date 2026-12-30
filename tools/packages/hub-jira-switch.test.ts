// Scope: the two settings that turn Jira on, `sources.jira` of the Hub and `jira`
// of a dispatcher's publisher, in all four combinations, with a Linear issue at
// work beside the Jira one. Without both, nothing is written to Jira.
import { expect, setDefaultTimeout, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { openJiraWorld, US } from "./hub-jira-e2e-world.ts";
import { makeLinearIssue, ORG_A } from "./hub-linear-e2e-fixture.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";
import { HOST_PACKAGE, runChildHost } from "./hub-linear-e2e-world.ts";

setDefaultTimeout(60_000);
const soon = async (ms: number, signal?: AbortSignal) => {
  await sleep(Math.min(ms, 5), undefined, signal ? { signal } : undefined);
};

test.each([
  { hub: false, host: false },
  { hub: false, host: true },
  { hub: true, host: false },
  { hub: true, host: true },
])("the Hub's setting $hub and the dispatcher's $host", async (settings) => {
  await using world = await openJiraWorld({}, settings);
  const host = openAttempts(world, {}, {}, soon);
  if (!settings.hub) {
    expect(world.obstacle()).toBe("not-a-target");
    expect(world.jira.requests).toEqual([]);
  } else if (!settings.host) {
    await expect(host.takeNewest()).rejects.toThrow("tool-mismatch");
    expect(world.writes()).toEqual([]);
  } else {
    await host.takeNewest();
    expect(world.snapshot().tracker.issueKey).toBe("PROJ-1");
    expect(world.shown()).toEqual([null, "To Do"]);
  }
  const written = world.writes().length;
  expect(written).toBe(settings.hub && settings.host ? 6 : 0);

  const issue = makeLinearIssue("lin-1", { identifier: "ENG-1" });
  world.linear.issues.set(issue.id, issue);
  await world.offerPickup(issue.id);
  await host.takeNewest(new AbortController().signal);
  expect(world.snapshot().tracker).toMatchObject({
    ...{ sourceInstanceId: ORG_A, issueKey: "ENG-1" },
  });
  // The claim, and what gives it back after the agent's refusal.
  expect(world.linear.mutations).toMatchObject({
    ...{ stateUpdates: 2, assignUpdates: 2, commentCreates: 0 },
  });
  expect(world.writes()).toHaveLength(written);
});

test("work that is published keeps the claim, and no host settles the issue after its merge", async () => {
  await using world = await openJiraWorld();
  const run = await runChildHost({
    ...{ mode: "pickup", configFile: world.hostConfigFile },
    ...{ hostPackage: HOST_PACKAGE, patchFile: world.patchFile },
    ...{ draftTitle: "Fix the queue", draftBody: "It drops nothing now." },
    maxSleepMs: 5,
  });
  expectSpawnExit(run, 0, "pickup child");
  const [pull, ...others] = world.forge.pulls;
  expect(others).toEqual([]);
  if (!pull) throw new Error("No pull request was opened");
  expect(pull.title).toContain("PROJ-1");
  expect(pull.draft).toBe(true);
  const claim = ["assign", "move 21", "mark"];
  expect(world.writes()).toEqual(claim);
  expect(world.shown()).toEqual([US.accountId, "In Progress"]);
  expect(new Set(world.effects())).toEqual(new Set(["confirmed-applied"]));

  world.tracker.merge(pull.number, "squash");
  await world.recordMergedPr(pull.number);
  await world.offerFollowup(pull.number);
  const host = openAttempts(world, {}, {}, soon);
  await expect(host.takeNewest()).rejects.toThrow("tool-mismatch");
  expect(world.agentRan()).toBe(false);
  expect(world.writes()).toEqual(claim);
});
