// Scope: a Jira pickup on the production path of a host, against a real Hub and
// a stand-in Jira: the claim before the agent, the look right before it, and
// what happens to the claim when the agent does not start or refuses.
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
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
const CLAIM = ["assign", "move 21", "mark"];
const UNDO = ["move 11", "unassign", "unmark"];
const FREE = [null, "To Do"];
const PERSON = {
  ...{ accountId: "person-2", accountType: "atlassian" as const },
  ...{ displayName: "person-2", active: true },
};

/** Jira shows everything at once here, so a wait only repeats the question. */
const soon = async (ms: number, signal?: AbortSignal) => {
  await sleep(Math.min(ms, 5), undefined, signal ? { signal } : undefined);
};
const open = (
  world: JiraWorld,
  checks: Parameters<typeof openAttempts>[2] = {},
  harness: Parameters<typeof openAttempts>[1] = {},
) => openAttempts(world, harness, checks, soon);
type Host = ReturnType<typeof openAttempts>;
const eventsOf = ({ events }: Host) => events.map(({ event }) => event);
const reasonOf = ({ events }: Host, name: string) =>
  events.findLast(({ event }) => event === name)?.details as
    | { reason?: string }
    | undefined;
const once = (act: () => void) => {
  let isDone = false;
  return () => {
    if (!isDone) act();
    isDone = true;
    return true;
  };
};

test("an agent starts on a claimed issue, and its refusal gives the claim back", async () => {
  const words = [{ type: "text", text: "The queue drops work." }];
  await using world = await openJiraWorld({
    description: {
      ...{ type: "doc", version: 1 },
      content: [{ type: "paragraph", content: words }],
    },
  });
  const host = open(world);
  await host.takeNewest();
  expect(world.agentRan()).toBe(true);
  // What people wrote, and not Jig's own marker.
  expect(world.snapshot().tracker).toEqual({
    sourceInstanceId: expect.stringContaining("jira."),
    itemId: ISSUE,
    issueKey: "PROJ-1",
    state: "In Progress",
    labels: ["ready-for-hub"],
    title: "Issue 1",
    body: "The queue drops work.",
  });
  expect(world.writes()).toEqual([...CLAIM, ...UNDO]);
  expect(world.shown()).toEqual(FREE);
  expect(eventsOf(host)).toContain("claim-undone");
  // As for every tracker beside GitHub, a person reads why the agent refused.
  expect(world.work()?.refusalHold).toBeDefined();
});

test("the claim's own changes do not stop its launch, and another one does", async () => {
  for (const isOther of [false, true]) {
    await using world = await openJiraWorld();
    const reads: Promise<void>[] = [];
    const host = open(world, {
      canLaunch: once(() => {
        if (isOther) world.jira.change(ISSUE, { summary: "Another" }, PERSON);
        reads.push(world.read());
      }),
      ready: async () => {
        await Promise.all(reads);
        return {};
      },
    });
    await world.read();
    await host.takeNewest();
    await Promise.all(reads);
    expect(world.agentRan()).toBe(!isOther);
    expect(world.writes()).toEqual([...CLAIM, ...UNDO]);
    expect(world.shown()).toEqual(FREE);
    if (!isOther) continue;
    expect(reasonOf(host, "launch-refused")).toMatchObject({
      code: "stale-revision",
    });
    // It is nobody's fault, so the next change offers it again.
    expect(world.work()?.refusalHold).toBeUndefined();
    await world.read();
    await world.offer();
    await host.takeNewest(new AbortController().signal);
    expect(world.agentRan()).toBe(true);
  }
});

test("whoever takes the issue between the proof and the launch keeps it", async () => {
  await using world = await openJiraWorld();
  const host = open(world, {
    canLaunch: once(() =>
      world.jira.change(ISSUE, { assignee: PERSON }, PERSON),
    ),
  });
  await host.takeNewest();
  expect(world.agentRan()).toBe(false);
  expect(world.shown()).toEqual([PERSON.accountId, "To Do"]);
  expect(world.writes()).toEqual([...CLAIM, "move 11", "unmark"]);
  expect(eventsOf(host)).toContain("claim-left");
  expect(world.work()?.refusalHold).toBeUndefined();
});

test("a last look that shows nothing certain is repeated outside the ledger's turn", async () => {
  await using world = await openJiraWorld();
  let isSilent = false;
  let failed = 0;
  world.jira.state.override = async ({ method, rawPath }) => {
    if (!isSilent || method !== "GET" || !rawPath.endsWith("/changelog"))
      return undefined;
    failed += 1;
    if (failed === 3) isSilent = false;
    return new Response("{}", { status: 503 });
  };
  const host = open(world, {
    canLaunch: once(() => {
      isSilent = true;
    }),
  });
  await host.takeNewest();
  expect(failed).toBe(3);
  expect(world.agentRan()).toBe(true);
  expect(eventsOf(host).filter((event) => event === "started")).toHaveLength(1);
  expect(world.writes()).toEqual([...CLAIM, ...UNDO]);
});

test("a refused claim starts nothing and costs no attempt", async () => {
  await using world = await openJiraWorld();
  world.jira.change(ISSUE, { assignee: PERSON }, PERSON);
  const host = open(world);
  await host.takeNewest();
  expect(world.agentRan()).toBe(false);
  expect(world.writes()).toEqual([]);
  expect(reasonOf(host, "not-started")?.reason).toContain("someone else");
  expect(reasonOf(host, "released")?.reason).toBe("source-ineligible");
});

test("an issue that a person gave to the Hub's account is refused without a hold", async () => {
  await using world = await openJiraWorld();
  world.jira.change(ISSUE, { assignee: US }, PERSON);
  const host = open(world);
  await host.takeNewest();
  expect(world.writes()).toEqual([]);
  expect(reasonOf(host, "not-started")?.reason).toContain("already assigned");
  expect(reasonOf(host, "released")?.reason).toBe("source-ineligible");
  expect(world.work()?.refusalHold).toBeUndefined();
});

test("a stop of the host during the claim gives back what is written", async () => {
  for (const nth of [1, 2, 3]) {
    await using world = await openJiraWorld();
    let count = 0;
    const host = open(world);
    world.jira.state.afterWrite = () => {
      count += 1;
      if (count === nth) host.shutdown.abort();
      return undefined;
    };
    await host.takeNewest();
    expect(world.agentRan()).toBe(false);
    expect(world.shown()).toEqual(FREE);
    expect(world.writes()).toEqual([
      ...CLAIM.slice(0, nth),
      ...(nth > 1 ? UNDO : UNDO.slice(1)).slice(0, nth),
    ]);
    expect(world.work()?.refusalHold).toBeUndefined();
  }
});

test("a stop that ends before Jira shows the undo leaves the rest to the next process", async () => {
  await using world = await openJiraWorld();
  // Jira's lateness is real here, and so are the waits for it.
  const host = openAttempts(world, {}, {}, async (ms, signal) => {
    await sleep(ms, undefined, signal ? { signal } : undefined).catch(
      () => undefined,
    );
  });
  const { state } = world.jira;
  // The time that a stopping host has for the undo, cut short.
  const real = globalThis.setTimeout;
  using _short = spyOn(globalThis, "setTimeout").mockImplementation(((
    act: () => void,
    ms?: number,
    ...rest: unknown[]
  ) => real(act, ms === 25_000 ? 500 : ms, ...rest)) as typeof setTimeout);
  let isStopped = false;
  state.afterWrite = () => {
    if (!isStopped && world.writes().length === 4) {
      isStopped = true;
      state.historyLagMs = 3_600_000;
      host.shutdown.abort("host-shutdown");
    }
    return undefined;
  };
  await host.takeNewest();
  const left = world.writes();
  expect(left).not.toContain("unmark");
  // Neither given back nor told: the slot has it, and the lease still stands.
  expect(host.ports.slots.held()).toHaveLength(1);
  expect(eventsOf(host)).not.toContain("released");
  expect(world.work()?.attempt?.terminal ?? null).toBeNull();
  expect(world.work()?.refusalHold).toBeUndefined();

  const nowMs = state.nowMs;
  state.nowMs = () => nowMs() + 3_600_000;
  state.historyLagMs = 0;
  const ending = new AbortController();
  const running = runHost(
    { ...host.ports, takeOver: host.takeOver },
    ending.signal,
  );
  while (host.ports.slots.held().length > 0) await sleep(5);
  ending.abort();
  await running;
  // It ends what was begun, sends nothing twice, and only then a person hears
  // why the agent refused.
  expect(world.writes()).toEqual([...CLAIM, ...UNDO]);
  expect(world.shown()).toEqual(FREE);
  expect(eventsOf(host)).toContain("claim-undone");
  expect(world.work()?.refusalHold).toBeDefined();
});

test("an undo that nobody can see the end of keeps the issue from everybody until a person looks", async () => {
  await using world = await openJiraWorld();
  const host = open(world, {
    canLaunch: once(() => {
      world.jira.change(ISSUE, { labels: ["jig:hold"] }, PERSON);
      world.jira.state.beforeWrite = ({ rawPath }) =>
        rawPath.endsWith("/assignee") ? "kill" : undefined;
    }),
  });
  await host.takeNewest();
  expect(world.agentRan()).toBe(false);
  expect(world.writes()).toEqual([...CLAIM, "move 11", "unassign"]);
  expect(world.shown()).toEqual([US.accountId, "To Do"]);
  const hold = world.work()?.refusalHold;
  expect(hold).toBeDefined();
  // The Hub has it now, so the host keeps nothing of the attempt.
  expect(reasonOf(host, "released")?.reason).toBe("completed");
  expect(host.ports.slots.held()).toEqual([]);
  expect(JSON.stringify(world.work())).toContain(
    "Jig could not take back its assignee",
  );
  // The person frees the issue by hand, and still nobody gets it.
  world.jira.change(ISSUE, { assignee: null, labels: ["ready-for-hub"] });
  await world.read();
  expect(world.obstacle()).toBe("work-held");
});

test("a tracker that this host has no settings for is refused before any claim", async () => {
  await using world = await openJiraWorld();
  const settings = JSON.parse(
    await Bun.file(`${world.stateDir}/publisher.json`).text(),
  );
  delete settings.jira;
  writeFileSync(`${world.stateDir}/publisher.json`, JSON.stringify(settings), {
    mode: 0o600,
  });
  await expect(open(world).takeNewest()).rejects.toThrow("tool-mismatch");
  expect(world.writes()).toEqual([]);
});
