// Scope: a Jira claim that could not be taken back whole, on the production
// path of a host against a real Hub: what happens beside the undo, whether the
// Hub takes the hold for a person, and what becomes of the slot if it does not.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
  EnrollmentFailure,
  HubRefusal,
} from "../../packages/protocol/src/enrollment-failure.ts";
import { JIRA_STOP_PATH } from "../../packages/protocol/src/jira-claim.ts";
import { markerText } from "../../packages/dispatcher/src/publisher/jira-claim-look.ts";
import * as F from "./hub-jira-fixture.ts";
import {
  ISSUE,
  type JiraWorld,
  openJiraWorld,
  US,
} from "./hub-jira-e2e-world.ts";
import { pause } from "../../packages/dispatcher/src/host/lease.ts";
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

/** Another server's marker on the issue. */
async function markAsAnother({ jira }: JiraWorld) {
  const text = markerText("hub-other", "f".repeat(32));
  const content = [{ type: "paragraph", content: [{ type: "text", text }] }];
  const url = `${jira.url}ex/jira/${F.CLOUD_ID}/rest/api/3/issue/${ISSUE}/comment`;
  const said = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer invented-writer",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ body: { type: "doc", version: 1, content } }),
  });
  expect(said.status).toBe(201);
}

/** Whether the Hub offers nothing more of the project. */
const isStopped = async ({ intake }: JiraWorld) =>
  JSON.stringify(await intake.bindings.list()).includes('"another-hub"');

const TELL = ["refused for good", "answered late", "never answered"] as const;
const HOLD = ["taken", "refused at first"] as const;
const WROTE = ["all of its claim", "nothing"] as const;
const WORDS = TELL.flatMap((tell) =>
  HOLD.flatMap((hold) => WROTE.map((wrote) => ({ tell, hold, wrote }))),
);

/** The Hub's part: what becomes of the word that stops the project, and of the
 * one that holds the issue. */
function hear(
  world: JiraWorld,
  { hub }: ReturnType<typeof openAttempts>,
  { tell, hold }: Pick<(typeof WORDS)[number], "tell" | "hold">,
) {
  const client = hub.client as {
    signed: (path: string, ...of: unknown[]) => Promise<unknown>;
  };
  const signed = client.signed.bind(client);
  const seen = { stops: 0, holds: 0 };
  client.signed = async (path, ...of) => {
    if (path === "/v1/work/result") {
      seen.holds += 1;
      if (seen.holds === 1 && hold === "refused at first")
        moveEvidence(world, 1);
    }
    if (path !== JIRA_STOP_PATH) return await signed(path, ...of);
    seen.stops += 1;
    if (tell === "refused for good")
      throw new HubRefusal("invalid-request", "Not this one");
    if (tell === "never answered" || seen.stops < 5)
      throw new EnrollmentFailure("hub-unreachable", "No answer");
    return await signed(path, ...of);
  };
  return seen;
}

test.each(WORDS)(
  "another server that the Hub does not hear of is told to a person: word $tell, hold $hold, claim wrote $wrote",
  async ({ tell, hold, wrote }) => {
    await using world = await openJiraWorld();
    const isBefore = wrote === "nothing";
    if (isBefore) await markAsAnother(world);
    let marked: Promise<void> | undefined;
    // The look right before the launch waits for it.
    world.jira.state.override = async ({ method }) => {
      if (method === "GET") await marked;
      return undefined;
    };
    const canLaunch = () => {
      if (!isBefore) marked ??= markAsAnother(world);
      return true;
    };
    const host = openAttempts(world, {}, { canLaunch }, soon);
    const seen = hear(world, host, { tell, hold });
    await host.takeNewest();
    if (seen.holds > 0 && hold === "refused at first") {
      expect(slotsOf(host)).toBe(1);
      moveEvidence(world, -1);
      await restart(host);
    }
    expect(slotsOf(host)).toBe(0);
    expect(world.agentRan()).toBe(false);
    const isLate = tell === "answered late";
    expect(await isStopped(world)).toBe(isLate);
    const work = world.work();
    const reason = work?.refusalHold && work.attempt?.refusal;
    expect(reason?.includes("this Jira project is not stopped") ?? false).toBe(
      !isLate,
    );
    // Whatever stands of the claim is told as well.
    if (!isBefore) expect(reason).toContain("take back its status");
    // Only a silence is worth another try.
    if (tell === "refused for good") expect(seen.stops).toBeLessThan(6);
  },
);

test("after the lease the Hub still hears of another server, and nothing says that a person was told", async () => {
  await using world = await openJiraWorld();
  let marked: Promise<void> | undefined;
  world.jira.state.override = async ({ method }) => {
    if (method === "GET") await marked;
    return undefined;
  };
  const canLaunch = () => {
    marked ??= markAsAnother(world);
    return true;
  };
  const host = openAttempts(world, {}, { canLaunch }, (ms, signal) =>
    pause(Math.min(ms, 5), signal ?? new AbortController().signal),
  );
  const client = host.hub.client as {
    signed: (path: string, ...of: unknown[]) => Promise<unknown>;
  };
  const signed = client.signed.bind(client);
  const stop = new AbortController();
  client.signed = async (path, ...of) => {
    const isWord = path === JIRA_STOP_PATH || path === "/v1/work/result";
    if (!isWord) return await signed(path, ...of);
    stop.abort("host-shutdown");
    throw new EnrollmentFailure("hub-unreachable", "No answer");
  };
  // A stopped host gives its last word 25 seconds.
  const timer = globalThis.setTimeout;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    act: () => void,
    ms: number,
  ) => timer(act, ms === 25_000 ? 10 : ms)) as never);
  await host.takeNewest(stop.signal).finally(() => timers.mockRestore());
  client.signed = signed;
  expect(slotsOf(host)).toBe(1);
  expect(await isStopped(world)).toBe(false);
  await world.lapse();
  const since = await restart(host);
  expect(slotsOf(host)).toBe(0);
  expect(await isStopped(world)).toBe(true);
  expect(since).toContain("claim-left");
  expect(since).not.toContain("finished");
  expect(world.work()?.refusalHold).toBeUndefined();
});

test("the agent's own reason comes before what of the claim was left", async () => {
  await using world = await openJiraWorld();
  const { state } = world.jira;
  state.transitions = { ...(state.transitions as object), "3": [] } as never;
  const said = `Which of the two queues is meant? ${"More. ".repeat(40)}`;
  const answer = { code: "outside-scope", reason: said };
  const host = openAttempts(world, answer as never, {}, soon);
  await host.takeNewest();
  const work = world.work();
  expect(work?.refusalHold).toBeDefined();
  const reason = work?.attempt?.refusal ?? "";
  expect(reason).toContain("Which of the two queues is meant?");
  expect(reason).toContain("Jig could not take back its status");
});
