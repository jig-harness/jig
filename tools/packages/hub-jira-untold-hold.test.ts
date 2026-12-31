// Scope: a Jira claim that could not be taken back whole, on the production
// path of a host against a real Hub: what happens beside the undo, whether the
// Hub takes the hold for a person, and what becomes of the slot if it does not.
// Also what the host's Jira port gives an agent of the comments, and when it
// forgets a claim.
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
import { REPO } from "./hub-linear-e2e-fixture.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";

setDefaultTimeout(60_000);
/** The token of the Hub's own account. */
const WRITER = "invented-writer";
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
const markAsAnother = (world: JiraWorld) =>
  comment(world, markerText("hub-other", "f".repeat(32)));

async function comment({ jira }: JiraWorld, text: string, by = WRITER) {
  const content = [{ type: "paragraph", content: [{ type: "text", text }] }];
  const url = `${jira.url}ex/jira/${F.CLOUD_ID}/rest/api/3/issue/${ISSUE}/comment`;
  const said = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${by}`,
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

/** Take the newest offer. A host that is told to stop has 25 seconds for its
 * last words, and this one nearly none. */
async function endSoon(host: Host, stopped: AbortSignal) {
  const timer = globalThis.setTimeout;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    act: () => void,
    ms: number,
  ) => timer(act, ms === 25_000 ? 10 : ms)) as never);
  await host.takeNewest(stopped).finally(() => timers.mockRestore());
}

/** A host that was stopped before the Hub heard of another server or held the
 * issue, and a way to say how the Hub answers the word from then on. */
async function stoppedUnheard(world: JiraWorld) {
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
  await endSoon(host, stop.signal);
  expect(slotsOf(host)).toBe(1);
  expect(await isStopped(world)).toBe(false);
  let stops = 0;
  /** Returns how often the Hub is told until the host follows its feed. */
  async function comeBack(refusal?: Error) {
    stops = 0;
    client.signed = async (path, ...of) => {
      if (path === JIRA_STOP_PATH) {
        stops += 1;
        if (refusal) throw refusal;
      }
      return await signed(path, ...of);
    };
    const events = await restart(host);
    return { events, stops };
  }
  return { host, comeBack };
}

test("after the lease the Hub still hears of another server, and nothing says that a person was told", async () => {
  await using world = await openJiraWorld();
  const { host, comeBack } = await stoppedUnheard(world);
  await world.lapse();
  const { events } = await comeBack();
  expect(slotsOf(host)).toBe(0);
  expect(await isStopped(world)).toBe(true);
  expect(events).toContain("claim-left");
  expect(events).not.toContain("finished");
  expect(world.work()?.refusalHold).toBeUndefined();
});

test("after the lease a silence of the Hub keeps the slot, and a refusal for good does not", async () => {
  await using world = await openJiraWorld();
  const { host, comeBack } = await stoppedUnheard(world);
  await world.lapse();
  const silence = new EnrollmentFailure("hub-unreachable", "No answer");
  for (const _ of [1, 2]) {
    // The host goes on with its feed after a few tries.
    const { stops } = await comeBack(silence);
    expect(stops).toBeGreaterThan(1);
    expect(stops).toBeLessThan(12);
    expect(slotsOf(host)).toBe(1);
  }
  const { stops } = await comeBack(new HubRefusal("invalid-request", "No"));
  expect(stops).toBe(1);
  expect(slotsOf(host)).toBe(0);
  expect(await isStopped(world)).toBe(false);
});

test("the silence is over at the next start, and the project stops", async () => {
  await using world = await openJiraWorld();
  const { host, comeBack } = await stoppedUnheard(world);
  await world.lapse();
  await comeBack(new EnrollmentFailure("hub-unreachable", "No answer"));
  await comeBack();
  expect(slotsOf(host)).toBe(0);
  expect(await isStopped(world)).toBe(true);
});

test("a Hub in quarantine renews no lease, and is still asked for the hold", async () => {
  await using world = await openJiraWorld();
  const host = await leaveAssigned(world, () => moveEvidence(world, 1));
  expect(slotsOf(host)).toBe(1);
  const { hub } = host.ports;
  hub.renew = ({ leaseId }) =>
    Promise.resolve({ leaseId, status: "quarantine-active", endsAtMs: 0 });
  // Not taken: the lease may still live, so the next process tells it again.
  await restart(host);
  expect(slotsOf(host)).toBe(1);
  moveEvidence(world, -1);
  await restart(host);
  expect(world.work()?.refusalHold).toBeDefined();
  expect(slotsOf(host)).toBe(0);
});

/** An agent that refuses at length on an issue whose status has no way back.
 * `beside` happens once the agent has run, right before the first write. */
async function refuseAtLength(
  world: JiraWorld,
  beside: () => unknown = () => undefined,
) {
  const { state } = world.jira;
  state.transitions = { ...(state.transitions as object), "3": [] } as never;
  const reason = `Which of the two queues is meant? ${"More. ".repeat(40)}`;
  let isDone = false;
  state.beforeWrite = async ({ rawPath }) => {
    if (isDone || !world.agentRan() || !rawPath.endsWith("/assignee"))
      return undefined;
    isDone = true;
    await beside();
    return undefined;
  };
  const answer = { code: "outside-scope", reason };
  return openAttempts(world, answer as never, {}, soon);
}
const AGENT = "The attempt ended with: Which of the two queues is meant?";
const refusalOf = (world: JiraWorld) => {
  expect(world.work()?.refusalHold).toBeDefined();
  return world.work()?.attempt?.refusal ?? "";
};

test("a long reason of the agent comes last in the hold, after what an undo replaced and what stands", async () => {
  await using world = await openJiraWorld();
  const host = await refuseAtLength(world, () =>
    world.jira.change(ISSUE, { assignee: PERSON }, PERSON),
  );
  await host.takeNewest();
  const reason = refusalOf(world);
  const places = [
    'Somebody changed the assignee to "person-2"',
    "Jig could not take back its status",
    AGENT,
  ].map((words) => reason.indexOf(words));
  expect(places).not.toContain(-1);
  expect(places).toEqual(places.toSorted((left, right) => left - right));
});

test("evidence that the Hub did not take comes first in the hold, whole", async () => {
  await using world = await openJiraWorld();
  let marked: Promise<void> | undefined;
  world.jira.state.override = async ({ method }) => {
    if (method !== "GET" || !world.agentRan()) return undefined;
    marked ??= markAsAnother(world);
    await marked;
    return undefined;
  };
  const host = await refuseAtLength(world);
  hear(world, host, { tell: "refused for good", hold: "taken" });
  await host.takeNewest();
  const reason = refusalOf(world);
  expect(reason).toStartWith(
    "claim-not-undone: On this issue Jig found another server's claim marker",
  );
  expect(reason).toContain("put it back once that is gone.");
  expect(reason).toContain("take back its status");
});

test("a restart between the agent's saved refusal and the report still gives its reason", async () => {
  await using world = await openJiraWorld();
  const stop = new AbortController();
  const host = await refuseAtLength(world, async () => {
    stop.abort("host-shutdown");
    await sleep(100);
  });
  await endSoon(host, stop.signal);
  expect(slotsOf(host)).toBe(1);
  // Nothing was reported yet, which a next process would only send again.
  expect(host.events.map(({ event }) => event)).not.toContain("unpublished");
  expect(world.work()?.refusalHold).toBeUndefined();
  await restart(host);
  expect(refusalOf(world)).toContain(AGENT);
  expect(slotsOf(host)).toBe(0);
});

test("an agent is given every comment but the claim markers of the Hub's own account", async () => {
  await using world = await openJiraWorld();
  const marker = markerText("hub-1", "a".repeat(32));
  const quoted = `Before: ${marker} Keep the old queue.`;
  await comment(world, marker);
  await comment(world, quoted);
  await comment(world, `${marker} Keep the new one.`);
  await comment(world, marker, F.JIRA_TOKEN);
  await comment(world, "Is [jig-claim hub= the bot's?", F.JIRA_TOKEN);
  const { ports } = openAttempts(world, {}, {}, soon);
  const limits = { signal: AbortSignal.timeout(20_000), timeoutMs: 20_000 };
  const { workId = "" } = world.work() ?? {};
  const issue = await ports.jira?.readIssue(workId, REPO, limits, {
    openOnly: true,
  });
  expect(issue?.comments?.map(({ body }) => body)).toEqual([
    quoted,
    `${marker} Keep the new one.`,
    marker,
    "Is [jig-claim hub= the bot's?",
  ]);
});

test("a proved claim is forgotten once its attempt is over, however that ended", async () => {
  await using world = await openJiraWorld();
  const { claimNewest, ports } = openAttempts(world, {}, {}, soon);
  const { offer, grant } = await claimNewest();
  const { signal } = new AbortController();
  await ports.jira?.claim(offer, grant, signal, {}, () => undefined);
  await ports.jira?.lastLook?.(grant);
  ports.over?.(grant);
  await expect(ports.jira?.lastLook?.(grant)).rejects.toThrow(
    "Jira did not show whether the claim still stands",
  );
});
