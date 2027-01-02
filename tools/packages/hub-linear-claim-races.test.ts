// Scope: what else can happen while a Linear pickup is claimed and launched: a
// person's change that the Hub's facts do not show, a read that never comes, a
// lost lease, and a restart of the Hub or the host.
import { describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import {
  endPauses,
  pauseForSwitch,
} from "../../packages/dispatcher/src/host/pause.ts";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import type { ClaimRecord } from "../../packages/dispatcher/src/host/linear-claim.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  after,
  type ClaimWorld,
  ID,
  openClaimWorld,
  released,
  WORK_ID,
} from "./hub-linear-claim-world.ts";
import {
  makeLinearIssue,
  ORG_A,
  personEdit,
  type StandInLinearIssue,
  VIEWER_A,
} from "./hub-linear-e2e-fixture.ts";
import { HOST_PACKAGE, runChildHost } from "./hub-linear-e2e-world.ts";

const updatedAt = "2026-12-20T11:00:00.000Z";
const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
const PROGRESS = {
  id: "st-progress",
  name: "In Progress",
  type: "started",
} as const;

const until = async (seen: () => boolean) => {
  for (const end = Date.now() + 20_000; !seen(); await sleep(5))
    if (Date.now() > end) throw new Error("It did not happen in time");
};
const logged = (world: ClaimWorld, name: string) =>
  world.host.events.some(({ event }) => event === name);

describe("a person's change that arrives during the claim", () => {
  test("the agent gets the text as it is when the launch had to wait", async () => {
    await using world = await openClaimWorld();
    let reads = 0;
    after(world, "claim-assign", () => {
      world.linear.setOnBeforeRead(() => {
        reads += 1;
        if (reads !== 1) return;
        // Right after the host's read for the agent, before its launch.
        queueMicrotask(() =>
          setTimeout(() => {
            Object.assign(world.issue, { description: "New text", updatedAt });
          }, 5),
        );
      });
      return world.announceAndRead(1_500);
    });
    await world.host.takeNewest();
    expect(world.host.agentRan()).toBe(true);
    expect(world.host.issueText()).toBe("New text");
  }, 30_000);

  test("a new title ends the claim, and the next one gives the agent the new text", async () => {
    await using world = await openClaimWorld();
    const changed = { title: "Other work", description: "New text", updatedAt };
    after(world, "claim-state", async () => {
      Object.assign(world.issue, changed);
      await world.announceAndRead();
    });
    await world.host.takeNewest();
    expect(world.host.agentRan()).toBe(false);
    expect(world.issue).toMatchObject(changed);
    expect(world.remaining()).toBe(1);
    await world.offerPickup(ID);
    await world.host.takeNewest();
    expect(world.host.agentRan()).toBe(true);
    expect(world.host.issueText()).toBe("New text");
  }, 30_000);

  const acts: [string, "claim-state" | "claim-assign", object][] = [
    ["removes the pickup label", "claim-state", { labels: [] }],
    ["removes the pickup label", "claim-assign", { labels: [] }],
    ["removes the assignee", "claim-assign", { assignee: null }],
    // The issue then shows again what the Hub offered it on.
    ["puts it back", "claim-assign", { state: TODO, assignee: null }],
  ];
  test.each(acts)(
    "no agent starts when a person %s after the %s write",
    async (_what, kind, act) => {
      await using world = await openClaimWorld();
      after(world, kind, async () => {
        Object.assign(world.issue, act, { updatedAt });
        await world.announceAndRead();
      });
      await world.host.takeNewest();
      expect(world.host.agentRan()).toBe(false);
      expect(world.issue).toMatchObject(act);
    },
    30_000,
  );

  const early: [string, Partial<StandInLinearIssue>][] = [
    ["takes it", { assignee: { id: "user-p", displayName: "A person" } }],
    ["holds it", { labels: ["ready-for-hub", "jig:hold"] }],
    ["moves it", { state: TODO }],
  ];
  test.each(early)(
    "no agent starts when a person %s and the Hub reads it before the host reports its write",
    async (_what, act) => {
      await using world = await openClaimWorld();
      after(world, "claim-state", async () => {
        Object.assign(world.issue, act, { updatedAt });
        await world.announce();
        await world.pollLinear();
      });
      await world.host.takeNewest();
      expect(world.host.agentRan()).toBe(false);
      expect(world.issue).toMatchObject({ ...act, updatedAt });
    },
    30_000,
  );
});

describe("a claim that cannot go on", () => {
  test.each(["claim-state", "claim-assign"] as const)(
    "ends when the read of the %s write never comes, and starts again after it",
    async (kind) => {
      await using world = await openClaimWorld();
      const real = performance.now.bind(performance);
      let ahead = 0;
      using _clock = spyOn(performance, "now").mockImplementation(
        () => real() + ahead,
      );
      let announced = false;
      let busyReplies = 0;
      const realFetch = globalThis.fetch;
      using _fetch = spyOn(globalThis, "fetch").mockImplementation((async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const reply = await realFetch(input, init);
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (
          announced &&
          ahead === 0 &&
          url.includes("/v1/effect/reserve") &&
          !reply.ok &&
          (await reply.clone().text()).includes('"hub-busy"')
        ) {
          busyReplies += 1;
          // Advance only after untilRead has started and retried once, so a
          // slow write or read beforehand cannot bake `ahead` into its deadline.
          if (busyReplies >= 2) ahead = 180_000;
        }
        return reply;
      }) as typeof fetch);
      after(world, kind, async () => {
        await world.announce();
        announced = true;
      });
      const taken = await world.host.start();
      await Promise.race([
        taken.ended,
        sleep(15_000).then(() => {
          world.host.shutdown.abort();
          throw new Error("The claim hangs");
        }),
      ]);
      expect(world.host.agentRan()).toBe(false);
      expect(released(world)).toMatchObject({ reason: "source-ineligible" });
      expect(world.issue).toMatchObject({ state: TODO, assignee: null });
      announced = false;
      ahead = 0;
      expect(world.remaining()).toBe(1);
      await world.offerPickup(ID);
      await world.host.takeNewest();
      expect(world.host.agentRan()).toBe(true);
    },
    40_000,
  );

  test("gives back the state that a person chose just before the claim's write", async () => {
    const backlog = {
      id: "st-back",
      name: "Backlog",
      type: "backlog",
    } as const;
    await using world = await openClaimWorld({ state: backlog });
    let reads = 0;
    world.linear.answerEarly((query) => {
      // The host reads the issue before the claim, and again before it writes.
      if (query.includes("JigHostLinearIssue")) reads += 1;
      if (reads === 3 && query.includes("JigHostLinearIssue"))
        Object.assign(world.issue, { state: TODO });
      return undefined;
    });
    after(world, "claim-state", () => {
      world.host.shutdown.abort();
    });
    await world.host.takeNewest();
    expect(world.issue.state).toEqual(TODO);
  }, 30_000);

  test("changes nothing in Linear once another attempt may hold the issue", async () => {
    await using world = await openClaimWorld();
    let grant: Parameters<typeof world.host.hub.release>[0] | undefined;
    const { claim } = world.host.hub;
    using _claims = spyOn(world.host.hub, "claim").mockImplementation(
      async (asked) => (grant = await claim(asked)),
    );
    after(world, "claim-assign", () => world.announce());
    const taken = await world.host.start();
    await until(() => world.linear.mutations.assignUpdates === 1);
    if (!grant) throw new Error("Nothing was granted");
    await world.host.hub.release(grant, "host-shutdown");
    taken.renewNow();
    await taken.ended;
    expect(world.host.agentRan()).toBe(false);
    expect(world.issue).toMatchObject({ state: PROGRESS, assignee: VIEWER_A });
    expect(logged(world, "claim-left")).toBe(true);
  }, 30_000);
});

test("a claim cut short by a rate limit gives the state and assignee back when its next try never comes", async () => {
  await using world = await openClaimWorld();
  world.linear.answerEarly((query) =>
    query.includes("JigLinearAssign")
      ? new Response(null, { status: 429, headers: { "Retry-After": "30" } })
      : undefined,
  );
  let resume: (() => void) | undefined;
  after(world, "claim-state", () => {
    resume = pauseForSwitch(world.host.config.pauseFile);
  });
  try {
    const taken = await world.host.start();
    await Promise.race([
      taken.ended,
      sleep(15_000).then(() => {
        world.host.shutdown.abort();
        throw new Error("The claim hangs");
      }),
    ]);
  } finally {
    resume?.();
  }
  expect(world.host.agentRan()).toBe(false);
  expect(released(world)).toMatchObject({ reason: "tracker-rate-limited" });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
}, 30_000);

test("a host that is killed after a claim's first write puts the claim back before the next offer", async () => {
  await using world = await openClaimWorld();
  const { ports } = world.host;
  const { offer, grant } = await world.host.claimNewest();
  const slot = ports.slots.open();
  const record: ClaimRecord = {};
  const save = () =>
    slot.write({ phase: "granted", offer, grant, claim: record });
  save();
  const killed = new AbortController();
  after(world, "claim-state", () => killed.abort());
  await expect(
    ports.linear?.claim(offer, grant, killed.signal, record, save),
  ).rejects.toThrow("Stopped");
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
  const stop = new AbortController();
  const next = runHost(
    { ...ports, takeOver: world.host.takeOver },
    stop.signal,
  );
  await until(() => released(world) !== undefined);
  stop.abort();
  await next;
  expect(released(world)).toMatchObject({ reason: "source-ineligible" });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(world.linear.mutations.assignUpdates).toBe(0);
  expect(logged(world, "claim-undone")).toBe(true);
  await world.pollLinear();
  expect(world.remaining()).toBe(1);
  await world.offerPickup(ID);
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(world.linear.mutations.stateUpdates).toBe(4);
  expect(world.linear.mutations.assignUpdates).toBe(2);
}, 40_000);

/** Claim in a slot as a host that is killed after the state write, then start
 * the next host and wait until it has given the attempt back. */
async function killedAfterState(
  world: ClaimWorld,
  {
    endsAtMs,
    beforeRestart,
    unsaved = false,
    launched = false,
  }: {
    readonly endsAtMs?: number;
    readonly beforeRestart?: (grant: Grant) => Promise<unknown>;
    /** The host dies after Linear took the write and before it saved the answer. */
    readonly unsaved?: boolean;
    /** The host dies once it wrote that it launches, before any worker started. */
    readonly launched?: boolean;
  } = {},
) {
  const { ports } = world.host;
  const { offer, grant } = await world.host.claimNewest();
  const slot = ports.slots.open();
  const record: ClaimRecord = {};
  const saved = { ...grant, ...(endsAtMs === undefined ? {} : { endsAtMs }) };
  const save = () => {
    if (unsaved && record.receipts) return;
    slot.write({ phase: "granted", offer, grant: saved, claim: record });
  };
  save();
  const killed = new AbortController();
  after(world, "claim-state", () => killed.abort());
  await expect(
    ports.linear?.claim(offer, grant, killed.signal, record, save),
  ).rejects.toThrow("Stopped");
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
  if (launched)
    slot.write({ phase: "launched", offer, grant: saved, claim: record });
  await beforeRestart?.(grant);
  const stop = new AbortController();
  const next = runHost(
    { ...ports, takeOver: world.host.takeOver },
    stop.signal,
  );
  await until(() => released(world) !== undefined);
  stop.abort();
  await next;
}

test("a killed host's claim is put back after the grant's first end while the Hub still counts the attempt as its host's", async () => {
  await using world = await openClaimWorld();
  await killedAfterState(world, { endsAtMs: 0 });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
}, 40_000);

test("a killed host's claim is put back when it died launching before any worker started", async () => {
  await using world = await openClaimWorld();
  await killedAfterState(world, { launched: true });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
}, 40_000);

test("a killed host's claim stays once the Hub released the attempt", async () => {
  await using world = await openClaimWorld();
  await killedAfterState(world, {
    beforeRestart: (grant) => world.host.hub.release(grant, "host-shutdown"),
  });
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
  expect(logged(world, "claim-undone")).toBe(false);
  expect(world.linear.mutations.stateUpdates).toBe(1);
}, 40_000);

test("a killed host's claim is put back when Linear took its write and the host never saved the answer", async () => {
  await using world = await openClaimWorld();
  await killedAfterState(world, { unsaved: true });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
}, 40_000);

test("a claim whose answer was lost leaves the claimant that a person assigned before recovery read the issue", async () => {
  await using world = await openClaimWorld();
  const { ports } = world.host;
  const { offer, grant } = await world.host.claimNewest();
  const slot = ports.slots.open();
  const record: ClaimRecord = {};
  const save = () =>
    slot.write({ phase: "granted", offer, grant, claim: record });
  save();
  const killed = new AbortController();
  // Linear takes the state write, its answer is lost, and a person assigns.
  world.linear.answerEarly((query) => {
    if (!query.includes("mutation JigLinearUpdateState")) return undefined;
    world.linear.answerEarly(undefined);
    Object.assign(world.issue, {
      state: PROGRESS,
      assignee: VIEWER_A,
      updatedAt,
    });
    killed.abort();
    return new Response(null, { status: 502 });
  });
  await expect(
    ports.linear?.claim(offer, grant, killed.signal, record, save),
  ).rejects.toThrow();
  const stop = new AbortController();
  const next = runHost(
    { ...ports, takeOver: world.host.takeOver },
    stop.signal,
  );
  await until(() => released(world) !== undefined);
  stop.abort();
  await next;
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: VIEWER_A });
  expect(logged(world, "claim-left")).toBe(true);
}, 40_000);

async function restartClaimHost(world: ClaimWorld) {
  const stop = new AbortController();
  const next = runHost(
    { ...world.host.ports, takeOver: world.host.takeOver },
    stop.signal,
  );
  try {
    await until(() => released(world) !== undefined);
  } finally {
    stop.abort();
    await next;
  }
}

test.each([
  ["a lost state response", "JigLinearUpdateState", null],
  ["a lost assignment response", "JigLinearAssign", VIEWER_A],
  ["an assignment already set by a person", undefined, VIEWER_A],
] as const)(
  "claim recovery preserves a matching edit after %s",
  async (_scenario, mutation, assignee) => {
    await using world = await openClaimWorld();
    const { ports } = world.host;
    const { offer, grant } = await world.host.claimNewest();
    const slot = ports.slots.open();
    const record: ClaimRecord = {};
    const save = () =>
      slot.write({ phase: "granted", offer, grant, claim: record });
    const killed = new AbortController();
    const edit = () =>
      Object.assign(world.issue, { state: PROGRESS, assignee, updatedAt });
    if (mutation) {
      world.linear.answerEarly((query) => {
        if (!query.includes(`mutation ${mutation}`)) return undefined;
        // The write never happened. A person chose the same value independently.
        edit();
        killed.abort();
        return new Response(null, { status: 502 });
      });
      await Promise.allSettled([
        ports.linear?.claim(offer, grant, killed.signal, record, save),
      ]);
      expect(killed.signal.aborted).toBe(true);
    } else {
      after(world, "claim-state", () => {
        edit();
      });
      await ports.linear?.claim(offer, grant, killed.signal, record, save);
    }
    await restartClaimHost(world);
    expect(world.issue).toMatchObject({ state: PROGRESS, assignee, updatedAt });
    expect(logged(world, "claim-left")).toBe(true);
  },
  40_000,
);

test("claim recovery preserves a matching state edit between its two writes", async () => {
  await using world = await openClaimWorld();
  const { ports } = world.host;
  const { offer, grant } = await world.host.claimNewest();
  const slot = ports.slots.open();
  const record: ClaimRecord = {};
  const save = () =>
    slot.write({ phase: "granted", offer, grant, claim: record });
  after(world, "claim-state", () => {
    // A person moves the issue away and back before the assignment is sent.
    personEdit(world.issue, { state: TODO }, "2026-12-20T10:00:01.100Z");
    personEdit(world.issue, { state: PROGRESS }, "2026-12-20T10:00:01.200Z");
  });
  await ports.linear?.claim(
    offer,
    grant,
    new AbortController().signal,
    record,
    save,
  );
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: VIEWER_A });
  await restartClaimHost(world);
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
  expect(world.linear.mutations.stateUpdates).toBe(1);
  expect(world.linear.mutations.assignUpdates).toBe(2);
}, 40_000);

test("claim recovery restores both writes after an unrelated edit between them", async () => {
  await using world = await openClaimWorld();
  const { ports } = world.host;
  const { offer, grant } = await world.host.claimNewest();
  const slot = ports.slots.open();
  const record: ClaimRecord = {};
  const save = () =>
    slot.write({ phase: "granted", offer, grant, claim: record });
  after(world, "claim-state", () => {
    // A person edits another field (a label, the title) before the assignment.
    personEdit(world.issue, {}, "2026-12-20T10:00:01.100Z");
  });
  await ports.linear?.claim(
    offer,
    grant,
    new AbortController().signal,
    record,
    save,
  );
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: VIEWER_A });
  await restartClaimHost(world);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
}, 40_000);

test("claim recovery keeps a person's state between writes made as two Linear users", async () => {
  await using world = await openClaimWorld();
  const { ports } = world.host;
  const { offer, grant } = await world.host.claimNewest();
  const slot = ports.slots.open();
  const record: ClaimRecord = {};
  const save = () =>
    slot.write({ phase: "granted", offer, grant, claim: record });
  after(world, "claim-state", () => {
    // A person moves the issue away and back, and the token is rotated.
    personEdit(world.issue, { state: TODO }, "2026-12-20T10:00:01.100Z");
    personEdit(world.issue, { state: PROGRESS }, "2026-12-20T10:00:01.200Z");
    world.linear.actAs(ORG_A, { id: "user-bot-a2", displayName: "Hub Bot A2" });
  });
  await ports.linear?.claim(
    offer,
    grant,
    new AbortController().signal,
    record,
    save,
  );
  await restartClaimHost(world);
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
  expect(world.linear.mutations.stateUpdates).toBe(1);
}, 40_000);

/** Claim as a host that is killed when Linear has `mutation` (or would have
 * it) and its answer is lost; `meanwhile` runs then. Restart the host. */
async function lostAnswer(
  world: ClaimWorld,
  mutation: "JigLinearUpdateState" | "JigLinearAssign",
  {
    applied = true,
    meanwhile = () => undefined,
  }: {
    readonly applied?: boolean;
    readonly meanwhile?: () => void;
  } = {},
) {
  const { ports } = world.host;
  const { offer, grant } = await world.host.claimNewest();
  const slot = ports.slots.open();
  const record: ClaimRecord = {};
  const save = () =>
    slot.write({ phase: "granted", offer, grant, claim: record });
  save();
  const killed = new AbortController();
  const lose = (query: string) => {
    if (!query.includes(`mutation ${mutation}`)) return false;
    meanwhile();
    killed.abort();
    return true;
  };
  if (applied) world.linear.dropAnswer(lose);
  else
    world.linear.answerEarly((query) =>
      lose(query) ? new Response(null, { status: 502 }) : undefined,
    );
  await Promise.allSettled([
    ports.linear?.claim(offer, grant, killed.signal, record, save),
  ]);
  expect(killed.signal.aborted).toBe(true);
  world.linear.dropAnswer(undefined);
  world.linear.answerEarly(undefined);
  await restartClaimHost(world);
}

describe("recovery tells the claim's own write from a person's by the issue's history", () => {
  test("a state write that Linear took, whose answer was lost, is taken back", async () => {
    await using world = await openClaimWorld();
    await lostAnswer(world, "JigLinearUpdateState");
    expect(world.issue).toMatchObject({ state: TODO, assignee: null });
    expect(world.linear.mutations.stateUpdates).toBe(2);
    expect(logged(world, "claim-undone")).toBe(true);
  }, 40_000);

  test("a person's matching state stays when the claim's write never applied", async () => {
    await using world = await openClaimWorld();
    await lostAnswer(world, "JigLinearUpdateState", {
      applied: false,
      meanwhile: () => personEdit(world.issue, { state: PROGRESS }, updatedAt),
    });
    expect(world.issue).toMatchObject({ state: PROGRESS, updatedAt });
    expect(world.linear.mutations.stateUpdates).toBe(0);
    expect(logged(world, "claim-left")).toBe(true);
  }, 40_000);

  test("an assignment that Linear took, whose answer was lost, is taken back alone", async () => {
    await using world = await openClaimWorld({ state: PROGRESS });
    await lostAnswer(world, "JigLinearAssign");
    expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
    expect(world.linear.mutations.stateUpdates).toBe(0);
    expect(world.linear.mutations.assignUpdates).toBe(2);
    expect(logged(world, "claim-undone")).toBe(true);
  }, 40_000);

  test("when the history since the claim is longer than one page, the claim stays", async () => {
    await using world = await openClaimWorld();
    await lostAnswer(world, "JigLinearUpdateState", {
      meanwhile: () => {
        // People edit other fields, which pushes the claim's entry off the page.
        world.issue.history = [
          ...(world.issue.history ?? []),
          ...Array.from({ length: 60 }, (_, n) => ({
            createdAt: `2026-12-20T10:30:${String(n).padStart(2, "0")}.000Z`,
            actorId: "user-p",
          })),
        ];
      },
    });
    expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
    expect(world.linear.mutations.stateUpdates).toBe(1);
    expect(logged(world, "claim-left")).toBe(true);
  }, 40_000);

  test("a state write settled by a read after its answer was lost is taken back with the assignment", async () => {
    await using world = await openClaimWorld();
    const { ports } = world.host;
    const { offer, grant } = await world.host.claimNewest();
    const slot = ports.slots.open();
    const record: ClaimRecord = {};
    const save = () =>
      slot.write({ phase: "granted", offer, grant, claim: record });
    save();
    let lost = false;
    world.linear.dropAnswer((query) => {
      if (lost || !query.includes("mutation JigLinearUpdateState"))
        return false;
      lost = true;
      return true;
    });
    const killed = new AbortController();
    after(world, "claim-assign", () => killed.abort());
    await Promise.allSettled([
      ports.linear?.claim(offer, grant, killed.signal, record, save),
    ]);
    expect(world.issue).toMatchObject({ state: PROGRESS, assignee: VIEWER_A });
    await restartClaimHost(world);
    expect(world.issue).toMatchObject({ state: TODO, assignee: null });
    expect(logged(world, "claim-undone")).toBe(true);
  }, 40_000);

  test("a person's state change after the assignment's read stays, and the assignment is taken back", async () => {
    await using world = await openClaimWorld();
    const { ports } = world.host;
    const { offer, grant } = await world.host.claimNewest();
    const slot = ports.slots.open();
    const record: ClaimRecord = {};
    const save = () =>
      slot.write({ phase: "granted", offer, grant, claim: record });
    save();
    world.linear.answerEarly((query) => {
      if (!query.includes("mutation JigLinearAssign")) return undefined;
      world.linear.answerEarly(undefined);
      // A person moves the issue away and back as the assignment is sent.
      personEdit(world.issue, { state: TODO }, "2026-12-20T10:00:01.100Z");
      personEdit(world.issue, { state: PROGRESS }, "2026-12-20T10:00:01.200Z");
      return undefined;
    });
    const killed = new AbortController();
    after(world, "claim-assign", () => killed.abort());
    await Promise.allSettled([
      ports.linear?.claim(offer, grant, killed.signal, record, save),
    ]);
    await restartClaimHost(world);
    expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
    expect(world.linear.mutations.stateUpdates).toBe(1);
  }, 40_000);

  /** Claim to the end in a slot, with `lose` choosing writes whose answer is
   * lost, then restart the host as if it had been killed before the launch. */
  async function claimedThenRestarted(
    world: ClaimWorld,
    lose: (query: string) => boolean = () => false,
    meanwhile: () => void = () => undefined,
  ) {
    const { ports } = world.host;
    const { offer, grant } = await world.host.claimNewest();
    const slot = ports.slots.open();
    const record: ClaimRecord = {};
    const save = () =>
      slot.write({ phase: "granted", offer, grant, claim: record });
    save();
    world.linear.dropAnswer(lose);
    await ports.linear?.claim(
      offer,
      grant,
      new AbortController().signal,
      record,
      save,
    );
    world.linear.dropAnswer(undefined);
    expect(world.issue).toMatchObject({ assignee: VIEWER_A });
    meanwhile();
    await restartClaimHost(world);
  }

  test("an assignment whose answer was lost and that the claim then saw done is taken back with the state", async () => {
    await using world = await openClaimWorld();
    let lost = false;
    await claimedThenRestarted(world, (query) => {
      if (lost || !query.includes("mutation JigLinearAssign")) return false;
      lost = true;
      return true;
    });
    expect(world.issue).toMatchObject({ state: TODO, assignee: null });
    expect(logged(world, "claim-undone")).toBe(true);
  }, 40_000);

  test("a person's state change after both answered writes stays, and the assignment is taken back", async () => {
    await using world = await openClaimWorld();
    const review = {
      id: "st-review",
      name: "In Review",
      type: "started",
    } as const;
    await claimedThenRestarted(world, undefined, () =>
      personEdit(world.issue, { state: review }, updatedAt),
    );
    expect(world.issue).toMatchObject({
      state: { id: "st-review" },
      assignee: null,
    });
  }, 40_000);

  test("a matching edit made as the host's own Linear user is taken back, as before", async () => {
    await using world = await openClaimWorld();
    await lostAnswer(world, "JigLinearUpdateState", {
      applied: false,
      meanwhile: () =>
        personEdit(world.issue, { state: PROGRESS }, updatedAt, VIEWER_A.id),
    });
    expect(world.issue).toMatchObject({ state: TODO, assignee: null });
    expect(logged(world, "claim-undone")).toBe(true);
  }, 40_000);
});

test.each([
  ["state", { state: { id: "st-review", name: "In Review", type: "started" } }],
  ["assignee", { assignee: { id: "user-p", displayName: "A person" } }],
] as const)(
  "a claim left over after a kill leaves the %s a person set in the meantime",
  async (_what, act) => {
    await using world = await openClaimWorld();
    const { ports } = world.host;
    const { offer, grant } = await world.host.claimNewest();
    const slot = ports.slots.open();
    const record: ClaimRecord = {};
    const save = () =>
      slot.write({ phase: "granted", offer, grant, claim: record });
    save();
    const killed = new AbortController();
    after(world, "claim-state", () => killed.abort());
    await expect(
      ports.linear?.claim(offer, grant, killed.signal, record, save),
    ).rejects.toThrow("Stopped");
    Object.assign(world.issue, act, { updatedAt });
    const stop = new AbortController();
    const next = runHost(
      { ...ports, takeOver: world.host.takeOver },
      stop.signal,
    );
    await until(() => released(world) !== undefined);
    stop.abort();
    await next;
    expect(world.issue).toMatchObject(act);
    expect(logged(world, "claim-left")).toBe(true);
  },
  40_000,
);

test("a follow-up makes both its writes while the Hub has yet to read each of them", async () => {
  await using world = await openClaimWorld();
  const child = { configFile: world.hostConfigFile, hostPackage: HOST_PACKAGE };
  // From the claim to the pull request, every write is announced as well.
  world.linear.setOnAfterMutation(() => world.announceAndRead());
  const pickup = await runChildHost({
    ...child,
    mode: "pickup",
    patchFile: world.patchFile,
  });
  expectSpawnExit(pickup, 0, "pickup child");
  const [pull] = world.forge.pulls;
  if (!pull) throw new Error("No pull request was opened");
  world.tracker.merge(pull.number, "squash");
  await world.recordMergedPr(pull.number);
  await world.offerFollowup(pull.number);
  world.linear.setOnAfterMutation(() => world.announce());
  const followup = await runChildHost({
    ...child,
    mode: "followup",
    followupComment: "Merged.",
  });
  expectSpawnExit(followup, 0, "followup child");
  expect(world.issue.state.name).toBe("Done");
  expect(world.issue.comments.at(-1)?.body).toContain(`/pull/${pull.number}`);
  expect(world.linear.mutations).toMatchObject({
    commentCreates: 1,
    settleStateUpdates: 1,
    claimStateUpdates: 1,
    assignUpdates: 1,
  });
}, 60_000);

test("an issue left In Progress starts by itself after a retry, and not while it is held", async () => {
  await using world = await openClaimWorld({ state: PROGRESS });
  // As a host leaves it that ends before the launch and spends the attempt.
  const { grant } = await world.host.claimNewest();
  const { hub } = world.host;
  await hub.release(grant, "refused-before-launch");
  const source = world.intake.issues;
  if (!source) throw new Error("No source is configured");
  const pickups = createPickups({
    storage: world.storage,
    clock: {
      wallMs: () => Temporal.Now.instant().epochMilliseconds,
      sleep: async () => "elapsed",
    },
    source,
    inTurn: (run: () => unknown) => run(),
    label: undefined,
    random: randomBytes,
  } as never);
  const offered = async () => {
    await pickups.evaluate(AbortSignal.timeout(5_000));
    const found = world.storage.workItem(WORK_ID, ["1001"]);
    return found !== undefined;
  };
  const change = async (labels: string[], second: number) => {
    Object.assign(world.issue, {
      labels,
      updatedAt: `2026-12-20T10:00:00.00${second}Z`,
    });
    await world.announce();
    await world.pollLinear();
  };
  expect(world.remaining()).toBe(0);
  await change(["ready-for-hub", "jig:hold"], 1);
  await expect(world.grantRetry(WORK_ID)).rejects.toThrow("work-held");
  expect(world.remaining()).toBe(0);
  await change(["ready-for-hub"], 2);
  await offered();
  expect(world.remaining()).toBe(0);
  await world.grantRetry(WORK_ID);
  await offered();
  await world.host.takeNewest();
  expect(world.host.agentRan()).toBe(true);
  // The stub refuses the pickup, so the host takes back its assignment.
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: null });
  expect(world.linear.mutations.assignUpdates).toBe(2);
  expect(world.linear.mutations.stateUpdates).toBe(0);
}, 40_000);

/** Pause the host as its `nth` harness check ends, which is before the claim.
 * The first start of the harness is not one: the host asks it then whether an
 * agent may ask a person. */
function pauseAfterCheck(world: ClaimWorld, nth: number) {
  const { harness, pauseFile } = world.host.config;
  if (!harness) throw new Error("this host names its harness");
  const real = `${harness.program}.real`;
  const checks = `${harness.program}.checks`;
  renameSync(harness.program, real);
  writeFileSync(
    harness.program,
    `#!/bin/sh
[ "$1" = stdio ] || exit 1
'${real}' "$@"
code=$?
echo >> '${checks}'
[ "$(wc -l < '${checks}')" -ne ${nth + 1} ] || : > '${pauseFile}'
exit $code
`,
    { mode: 0o755 },
  );
}

/** Run the host's loop. `resume` also ends the held poll, as any event does. */
function follow(world: ClaimWorld) {
  const { ports, hub } = world.host;
  const stop = new AbortController();
  const resumed = new AbortController();
  let last: Awaited<ReturnType<typeof hub.feed>> | undefined;
  const feed: typeof hub.feed = async (cursor, signal) => {
    if (resumed.signal.aborted) return await hub.feed(cursor, signal);
    try {
      const either = AbortSignal.any([signal, resumed.signal]);
      last = await hub.feed(cursor, either);
      return last;
    } catch (error) {
      if (signal.aborted || !resumed.signal.aborted || !last) throw error;
      return { ...last, events: [] };
    }
  };
  const ended = runHost(
    // This process is the host's one already, and the offers are made to it.
    { ...ports, hub: { ...hub, feed }, takeOver: async () => undefined },
    stop.signal,
  );
  return {
    resume() {
      endPauses(world.host.config.pauseFile);
      resumed.abort();
    },
    async [Symbol.asyncDispose]() {
      stop.abort();
      await ended;
    },
  };
}

const wasInterrupted = (world: ClaimWorld) =>
  world.host.events.some(
    ({ event, details }) =>
      event === "not-claimed" && JSON.stringify(details).includes("paused"),
  );

const offerIds = async (world: ClaimWorld) => {
  const batch = await world.host.hub.feed(null, AbortSignal.timeout(5_000));
  return batch.events.flatMap((event) =>
    event.kind === "work.offered" ? [event.payload.offerId] : [],
  );
};

test("an offer whose claim a pause interrupted is claimed after the resume", async () => {
  await using world = await openClaimWorld();
  const offered = await offerIds(world);
  expect(offered).toHaveLength(1);
  using claims = spyOn(world.host.hub, "claim");
  using declines = spyOn(world.host.hub, "decline");
  pauseAfterCheck(world, 1);
  await using loop = follow(world);
  await until(() => wasInterrupted(world));
  expect(claims).not.toHaveBeenCalled();
  loop.resume();
  await until(() => released(world) !== undefined);
  expect(claims.mock.calls.map(([{ offerId }]) => offerId)).toEqual(offered);
  expect(declines).not.toHaveBeenCalled();
  expect(world.host.agentRan()).toBe(true);
}, 40_000);

test("an offer that the Hub refused for good is not asked for again after a pause", async () => {
  await using world = await openClaimWorld();
  world.linear.issues.set("lin-71", makeLinearIssue("lin-71"));
  await world.offerPickup("lin-71");
  const [refused = "", interrupted = "", ...others] = await offerIds(world);
  expect(others).toEqual([]);
  const { claim } = world.host.hub;
  using claims = spyOn(world.host.hub, "claim").mockImplementation((asked) =>
    asked.offerId === refused
      ? Promise.reject(new HubRefusal("work-unavailable", "It is taken"))
      : claim(asked),
  );
  pauseAfterCheck(world, 2);
  await using loop = follow(world);
  await until(() => wasInterrupted(world));
  // The Hub still serves both offers when the host looks again.
  expect(await offerIds(world)).toEqual([refused, interrupted]);
  loop.resume();
  await until(() => released(world) !== undefined);
  expect(claims.mock.calls.map(([{ offerId }]) => offerId)).toEqual([
    refused,
    interrupted,
  ]);
}, 40_000);
