// Scope: a Jira claim that could not be taken back whole, on the production
// path of a host against a real Hub: what happens beside the undo, whether the
// Hub takes the hold for a person, and what becomes of the slot if it does not.
import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ISSUE,
  type JiraWorld,
  openJiraWorld,
  US,
} from "./hub-jira-e2e-world.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";

setDefaultTimeout(60_000);
const PERSON = {
  ...{ accountId: "person-2", accountType: "atlassian" as const },
  ...{ displayName: "person-2", active: true },
};
const soon = (ms: number, signal?: AbortSignal) =>
  sleep(Math.min(ms, 5), undefined, signal ? { signal } : undefined);

const change = (world: JiraWorld, statement: string) => {
  using db = new Database(world.hub.config.databasePath, { readwrite: true });
  db.run(statement);
};
const moveEvidence = (world: JiraWorld, by: number) =>
  change(world, `UPDATE work_order SET evidence_rev=evidence_rev+(${by})`);

const hasOpenAttempt = (world: JiraWorld) => {
  using db = new Database(world.hub.config.databasePath, { readonly: true });
  return (
    db.query("SELECT 1 FROM attempt WHERE terminal IS NULL").get() !== null
  );
};

/** A host whose undo loses Jira's answer to its last field, while `beside`
 * happens. */
async function leaveAssigned(
  world: JiraWorld,
  beside: () => unknown = () => undefined,
) {
  let isLost = false;
  const host = openAttempts(
    world,
    {},
    {
      canLaunch() {
        world.jira.change(
          ISSUE,
          { labels: ["ready-for-hub", "jig:hold"] },
          PERSON,
        );
        world.jira.state.beforeWrite = async ({ rawPath }) => {
          if (isLost || !rawPath.endsWith("/assignee")) return undefined;
          isLost = true;
          await beside();
          return "kill";
        };
        return true;
      },
    },
    soon,
  );
  await host.takeNewest();
  expect(isLost).toBe(true);
  expect(world.shown()).toEqual([US.accountId, "To Do"]);
  return host;
}
type Host = Awaited<ReturnType<typeof leaveAssigned>>;
const slotsOf = ({ ports }: Host) => ports.slots.held().length;

/** The next process of the host, until it has looked at every slot. */
async function restart(host: Host) {
  const from = host.events.length;
  const end = new AbortController();
  const running = runHost(
    { ...host.ports, takeOver: host.takeOver },
    end.signal,
  );
  const since = () => host.events.slice(from).map(({ event }) => event);
  while (!since().includes("following"))
    await Promise.race([sleep(5), running]);
  end.abort();
  await running;
  return since();
}

const BESIDE: Record<string, (world: JiraWorld) => unknown> = {
  "an edit that the Hub reads and would offer": async (world) => {
    world.jira.change(ISSUE, { summary: "New words" }, PERSON);
    await expect(world.offer()).rejects.toThrow("already-claimed");
  },
  "a stop of the work": (world) =>
    world.storage.recordWorkControl({
      ...{ requestId: "stop-1", action: "stop", actor: "operator" },
      ...{ target: world.work()?.workId ?? "", revision: 1 },
    }),
};
for (const [name, beside] of Object.entries(BESIDE))
  test(`the hold reaches a person beside ${name}`, async () => {
    await using world = await openJiraWorld();
    const host = await leaveAssigned(world, () => beside(world));
    expect(world.work()?.refusalHold).toBeDefined();
    expect(slotsOf(host)).toBe(0);
  });

test("a hold that the Hub does not take is told again by the next process", async () => {
  await using world = await openJiraWorld();
  const host = await leaveAssigned(world, () => moveEvidence(world, 1));
  expect(host.events).toContainEqual(
    expect.objectContaining({
      event: "unpublished",
      details: expect.objectContaining({ reason: "stale-revision" }),
    }),
  );
  expect(world.work()?.attempt?.terminal).toBeFalsy();
  expect(slotsOf(host)).toBe(1);
  // It asks once for each process, and goes on with other work.
  const again = await restart(host);
  expect(again.filter((event) => event === "unpublished")).toHaveLength(1);
  expect(slotsOf(host)).toBe(1);
  moveEvidence(world, -1);
  await restart(host);
  expect(world.work()?.refusalHold).toBeDefined();
  expect(slotsOf(host)).toBe(0);
  expect(world.writes().filter((write) => write === "unassign")).toHaveLength(
    1,
  );
});

test("a refusal that never changes keeps no slot after the lease", async () => {
  await using world = await openJiraWorld();
  const host = await leaveAssigned(world, () =>
    change(world, "UPDATE instance_root SET generation=generation+1"),
  );
  expect(slotsOf(host)).toBe(1);
  await world.lapse();
  await restart(host);
  expect(slotsOf(host)).toBe(0);
  // The marker stands, so the next claim asks a person.
  expect(world.writes()).not.toContain("unmark");
});

test("a slot that waits takes no place, and the next claim asks a person", async () => {
  await using world = await openJiraWorld();
  const host = await leaveAssigned(world, () => moveEvidence(world, 1));
  expect(slotsOf(host)).toBe(1);
  await world.lapse();
  world.jira.change(ISSUE, { labels: ["ready-for-hub"] }, PERSON);
  await world.offer();
  // The same process, whose limit is one attempt.
  await host.takeNewest();
  const refusalHold = world.work()?.refusalHold;
  expect(refusalHold?.attempt).toBe(2);
  expect(world.agentRan()).toBe(false);
  // The next process ends what waited, and writes nothing more to Jira.
  const writes = world.writes();
  await restart(host);
  expect(slotsOf(host)).toBe(0);
  expect(world.writes()).toEqual(writes);
});

test("a claim that wrote nothing keeps no slot, and the next one asks a person", async () => {
  await using world = await openJiraWorld();
  const host = await leaveAssigned(world, () => moveEvidence(world, 1));
  await world.lapse();
  await restart(host);
  world.jira.change(ISSUE, { labels: ["ready-for-hub"] }, PERSON);
  await world.offer();
  // The Hub refuses the hold of the second claim, which finds the first one's
  // marker and writes nothing.
  let isMoved = false;
  world.gate.onRequest = () => {
    if (isMoved || !hasOpenAttempt(world)) return;
    isMoved = true;
    moveEvidence(world, 1);
  };
  const writes = world.writes();
  await host.takeNewest();
  expect(isMoved).toBe(true);
  expect(host.events.at(-1)).toMatchObject({
    event: "released",
    details: { attempt: 2, reason: "source-ineligible" },
  });
  expect(world.work()?.refusalHold).toBeUndefined();
  expect(slotsOf(host)).toBe(0);
  await restart(host);
  await world.offer();
  await host.takeNewest();
  expect(world.work()?.refusalHold?.attempt).toBe(3);
  expect(world.writes()).toEqual(writes);
  expect(world.agentRan()).toBe(false);
  expect(slotsOf(host)).toBe(0);
});
