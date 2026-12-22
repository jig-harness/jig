// A Hub with two enrolled hosts: each issue is offered to one of them while it
// has a free slot and its grant names the repository, and an attempt whose
// host went away mid-attempt is ended once and offered to the other host.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { hostChoice } from "../../packages/hub/src/program/host-choice.ts";
import { startFollowups } from "../../packages/hub/src/program/followups.ts";
import { startLapses } from "../../packages/hub/src/program/lapses.ts";
import { issueNames } from "../../packages/hub/src/program/pickup-input.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { startRounds } from "../../packages/hub/src/program/rounds.ts";
import { LAPSE_GRACE_MS } from "../../packages/hub/src/storage/lapse.ts";
import type {
  AccountBudgetProvider,
  HostScope,
} from "../../packages/protocol/src/contract/entry.ts";
import { openHost, request, signedBy } from "./hub-enrollment-fixture.ts";
import {
  claim,
  feedOf,
  ISSUE,
  openOffers,
  REPO,
  refusal,
  SCOPE,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { baseAnswer, issueAnswer, list } from "./hub-read-fixture.ts";
import { PARTITION } from "./hub-offers-fixture.ts";

const LEASE_MS = 60_000;

async function twoHosts(
  secondScope: HostScope = SCOPE,
  firstSlots = 1,
  secondSlots = 1,
) {
  const offers = await openOffers();
  const { hub, scratch, reads } = offers;
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: Number(variables.number),
      url: `https://forge.example/${REPO}/issues/${variables.number}`,
    }),
  );
  const second = openHost(scratch, hub, "second");
  await offers.host.join({ ...request, scope: SCOPE, totalSlots: firstSlots });
  await second.join({
    ...request,
    scope: secondScope,
    totalSlots: secondSlots,
  });
  const hosts = [
    { host: offers.host, feed: offers.feed },
    { host: second, feed: feedOf(second, hub, scratch) },
  ];
  const idOf = ({ host }: (typeof hosts)[number]) =>
    host.state.current().hostId;
  /** The two hosts in the order: the one an offer went to, the other. */
  const byOffer = (hostId: string) => {
    const [first, other] = hosts;
    if (!first || !other) throw new Error("two hosts");
    return idOf(first) === hostId ? [first, other] : [other, first];
  };
  return { offers, hosts, idOf, byOffer };
}

test("with two hosts each issue is offered to one host with a free slot", async () => {
  const { offers, hosts, idOf } = await twoHosts();
  await using _offers = offers;
  for (const { feed } of hosts)
    expect((await feed.poll(null)).events).toEqual([]);
  const first = await offers.dispatch({ repo: REPO, number: "12" });
  const second = await offers.dispatch({ repo: REPO, number: "13" });
  expect([first.hostId, second.hostId].toSorted()).toEqual(
    hosts.map(idOf).toSorted(),
  );
  for (const { feed } of hosts)
    expect((await feed.poll(null)).events).toHaveLength(1);
  await expect(offers.dispatch({ repo: REPO, number: "14" })).rejects.toEqual(
    refusal("hosts-busy"),
  );
});

test("a single host is offered each issue, also beyond its slots, and once", async () => {
  await using offers = await openOffers();
  const { reads, host, feed } = offers;
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: Number(variables.number),
      url: `https://forge.example/${REPO}/issues/${variables.number}`,
    }),
  );
  await host.join({ ...request, scope: SCOPE, totalSlots: 1 });
  await feed.poll(null);
  await offers.dispatch({ repo: REPO, number: "12" });
  await offers.dispatch({ repo: REPO, number: "13" });
  expect((await feed.poll(null)).events).toHaveLength(2);
  await expect(offers.dispatch({ repo: REPO, number: "12" })).rejects.toEqual(
    refusal("already-offered"),
  );
});

test("an issue goes only to a host whose grant names its repository", async () => {
  const { offers, hosts, idOf } = await twoHosts({
    repositories: ["example-owner/other"],
    queues: ["default"],
  });
  await using _offers = offers;
  for (const { feed } of hosts) await feed.poll(null);
  const [own] = hosts;
  if (!own) throw new Error("two hosts");
  expect(await offers.dispatch(ISSUE)).toMatchObject({ hostId: idOf(own) });
  await expect(offers.dispatch({ repo: REPO, number: "13" })).rejects.toEqual(
    refusal("hosts-busy"),
  );
});

test("a host killed mid-attempt loses its issue once, to the other host", async () => {
  const { offers, hosts, idOf, byOffer } = await twoHosts();
  await using _offers = offers;
  const { hub, scratch } = offers;
  for (const { feed } of hosts) await feed.poll(null);
  const offered = await offers.dispatch(ISSUE);
  const [held, other] = byOffer(offered.hostId);
  if (!held || !other) throw new Error("two hosts");
  const claimedBy = async (
    side: typeof held,
    leaseId: string,
  ): Promise<void> => {
    const served = await side.feed.poll(null);
    expect(
      await claim({ ...offers, host: side.host }, served, leaseId, LEASE_MS),
    ).toMatchObject({ ok: true });
  };
  await claimedBy(held, "lease-1");

  // The holder is killed: it neither renews nor asks for its feed again.
  scratch.advance(LEASE_MS + LAPSE_GRACE_MS);
  await other.feed.poll(null);
  await expect(offers.dispatch()).rejects.toEqual(refusal("already-claimed"));
  expect(await hub.hub.lapseAttempts()).toMatchObject({
    ok: true,
    value: [
      { workId: WORK_ID, attempt: 1, hostId: idOf(held), givenBack: true },
    ],
  });
  expect(await offers.dispatch()).toMatchObject({ hostId: idOf(other) });
  await claimedBy(other, "lease-2");

  // The killed host comes back: its attempt is over and stays over.
  const {
    hostId,
    incarnation: boot,
    grantRevision,
  } = held.host.state.current();
  expect(
    await hub.hub.renewLeases({
      hostId,
      boot,
      grantRevision,
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      leases: [{ leaseId: "lease-1", workId: WORK_ID, attempt: 1 }],
    }),
  ).toMatchObject({ ok: true, value: [{ status: "attempt-closed" }] });

  // When the second host goes away as well, the work waits for a person.
  scratch.advance(LEASE_MS + LAPSE_GRACE_MS);
  await held.feed.poll(null);
  expect(await hub.hub.lapseAttempts()).toMatchObject({
    value: [{ attempt: 2, hostId: idOf(other), givenBack: false }],
  });
  await expect(offers.dispatch()).rejects.toEqual(
    refusal("attempts-exhausted"),
  );
});

test("the running Hub ends a lapsed attempt by itself and says which host left", async () => {
  const { offers, hosts, idOf, byOffer } = await twoHosts();
  await using _offers = offers;
  const { hub, scratch } = offers;
  for (const { feed } of hosts) await feed.poll(null);
  const offered = await offers.dispatch(ISSUE);
  const [held] = byOffer(offered.hostId);
  if (!held) throw new Error("two hosts");
  const served = await held.feed.poll(null);
  expect(
    await claim({ ...offers, host: held.host }, served, "lease-1", LEASE_MS),
  ).toMatchObject({ ok: true });
  scratch.advance(LEASE_MS + LAPSE_GRACE_MS);
  const told: unknown[] = [];
  const loop = startLapses({
    storage: hub.hub,
    clock: {
      sleep: async () => {
        await Bun.sleep(1);
        return "elapsed" as const;
      },
    },
    onLapse: (lapsed) => told.push(lapsed),
    onDefect: () => {
      throw new Error("a defect");
    },
  });
  await eventually("the lapse", () => told[0]);
  await loop[Symbol.asyncDispose]();
  expect(told).toEqual([
    expect.objectContaining({
      hostId: idOf(held),
      attempt: 1,
      givenBack: true,
    }),
  ]);
});

test("a result that waited out the Hub's absence is taken before its attempt can lapse", async () => {
  await using offers = await openOffers();
  const { hub, scratch, host, feed } = offers;
  await host.join({ ...request, scope: SCOPE, totalSlots: 1 });
  await feed.poll(null);
  await offers.dispatch(ISSUE);
  const served = await feed.poll(null);
  expect(await claim(offers, served, "lease-1", LEASE_MS)).toMatchObject({
    ok: true,
  });
  const [offered] = served.events;
  if (offered?.kind !== "work.offered") throw new Error("nothing was offered");
  // The agent finished while the Hub was away for longer than the lease.
  await hub.restart(0, undefined, () => scratch.advance(10 * 60_000));
  const waits: number[] = [];
  const looked = Promise.withResolvers<void>();
  const loop = startLapses({
    storage: hub.hub,
    clock: {
      async sleep(ms) {
        waits.push(ms);
        if (waits.length > 1) {
          looked.resolve();
          await Bun.sleep(1);
          return "elapsed";
        }
        const nowMs = scratch.clock.now();
        await hub.hub.recordWorkResult({
          hostId: host.state.current().hostId,
          authorityGeneration: 1,
          nowMs,
          id: "proposal",
          result: {
            idempotencyKey: "proposal",
            workId: WORK_ID,
            attempt: 1,
            leaseId: "lease-1",
            resultKind: "proposal",
            outcome: "proposed",
            evidenceRevision: offered.payload.evidenceRevision,
            patchDigest: `sha256:${"7".repeat(64)}`,
            completedAtMs: nowMs,
          },
        });
        return "elapsed";
      },
    },
    onLapse: () => {
      throw new Error("the finished work was given up");
    },
    onDefect: () => {
      throw new Error("a defect");
    },
  });
  await looked.promise;
  await loop[Symbol.asyncDispose]();
  // A host asks again after at most five minutes.
  expect(waits[0]).toBeGreaterThan(5 * 60_000);
  const { hostId, incarnation: boot, grantRevision } = host.state.current();
  expect(
    await hub.hub.renewLeases({
      hostId,
      boot,
      grantRevision,
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      leases: [{ leaseId: "lease-1", workId: WORK_ID, attempt: 1 }],
    }),
  ).toMatchObject({ ok: true, value: [{ status: "renewed" }] });
});

test("with several hosts one that stopped asking for its feed gets no offer", async () => {
  const { offers, hosts, idOf } = await twoHosts();
  await using _offers = offers;
  const [silent, asking] = hosts;
  if (!silent || !asking) throw new Error("two hosts");
  await silent.feed.poll(null);
  offers.scratch.advance(5 * 60_000);
  await asking.feed.poll(null);
  expect(await offers.dispatch(ISSUE)).toMatchObject({
    hostId: idOf(asking),
  });
  await expect(offers.dispatch({ repo: REPO, number: "13" })).rejects.toEqual(
    refusal("hosts-busy"),
  );
});

test("marked issues go to both hosts, one each, and the next waits for a slot", async () => {
  const { offers, hosts } = await twoHosts();
  await using _offers = offers;
  const { hub, reads, scratch, source, inTurn } = offers;
  const label = "pickup";
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: Number(variables.number),
      labels: list([{ name: label }]),
    }),
  );
  for (const number of [12, 13, 14])
    expect(
      await reads.refresher.refresh({
        partition: PARTITION,
        target: issueTarget(String(REPO_ID), String(number)),
      }),
    ).toEqual({ kind: "refreshed" });
  for (const { feed } of hosts) await feed.poll(null);
  await createPickups({
    storage: hub.hub,
    clock: { wallMs: scratch.clock.now, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source,
    label,
    inTurn,
  }).evaluate(new AbortController().signal);
  const offered: string[] = [];
  for (const { feed } of hosts) {
    const { events } = await feed.poll(null);
    expect(events).toHaveLength(1);
    offered.push(
      ...events.flatMap(({ payload }) =>
        "workId" in payload ? [payload.workId] : [],
      ),
    );
  }
  expect(new Set(offered).size).toBe(2);
  const { workIdOf } = issueNames(source);
  const waiting = hub.hub
    .pickupWork({
      partition: PARTITION,
      repositoryIds: [String(REPO_ID)],
      label,
      workIdOf,
    })
    .issues.filter(({ workId }) => !offered.includes(workId));
  expect(
    waiting.map(({ record }) =>
      record.waiting?.reasons.map(({ code }) => code),
    ),
  ).toEqual([["capacity-limit"]]);
});

test("rounds and follow-ups go to the host of the work's last attempt", async () => {
  const { offers, hosts, idOf } = await twoHosts();
  await using _offers = offers;
  const { hub, scratch, source, inTurn } = offers;
  for (const { feed } of hosts) await feed.poll(null);
  const [, last] = hosts;
  if (!last) throw new Error("two hosts");
  const pull = "pull:github.com:1001:41";
  for (const [start, due, offer] of [
    [startRounds, "roundsToOffer", "offerRound"],
    [startFollowups, "followupsToOffer", "offerFollowup"],
  ] as const) {
    const asked: { workId: string; hostId: string }[] = [];
    const storage = {
      ...hub.hub,
      [due]: () => (asked.length ? [] : [pull]),
      [offer]: async (input: { workId: string; hostId: string }) => {
        asked.push(input);
        return { ok: true, changed: true } as const;
      },
      lastHostOf: (workId: string) =>
        workId === pull ? idOf(last) : undefined,
    };
    const loop = start({
      storage: storage as typeof hub.hub,
      clock: {
        wallMs: scratch.clock.now,
        sleep: async () => {
          await Bun.sleep(1);
          return "elapsed" as const;
        },
      },
      random: randomBytes,
      source,
      inTurn,
      onDefect: () => {
        throw new Error("a defect");
      },
    });
    await eventually(`the ${offer}`, () => asked[0]);
    await loop?.[Symbol.asyncDispose]();
    expect(asked).toEqual([
      expect.objectContaining({ workId: pull, hostId: idOf(last) }),
    ]);
  }
});

test.each([
  ["round", startRounds, "roundsToOffer", "offerRound"],
  ["follow-up", startFollowups, "followupsToOffer", "offerFollowup"],
] as const)(
  "a taken-over pull request's %s is offered as soon as its host asks for the feed after a restart",
  async (_name, start, due, offer) => {
    await using offers = await openOffers();
    const { hub, scratch, host, feed, source, inTurn } = offers;
    await host.join({ ...request, scope: SCOPE, totalSlots: 1 });
    await feed.poll(null, { takenOverPulls: true });
    // Only the running Hub knows what its hosts can do.
    await hub.restart(0);
    const pull = "pull:github.com:1001:41";
    const asked: string[] = [];
    let looks = 0;
    const storage = {
      ...hub.hub,
      [due]: () => (asked.length ? [] : [pull]),
      [offer]: async ({ workId }: { workId: string }) => {
        asked.push(workId);
        return { ok: true, changed: true } as const;
      },
      isTakenOver: () => true,
    };
    const loop = start({
      storage: storage as typeof hub.hub,
      clock: {
        // Time stands still, so nothing is offered because a minute passed.
        wallMs: scratch.clock.now,
        sleep: async () => {
          looks += 1;
          await Bun.sleep(1);
          return "elapsed" as const;
        },
      },
      random: randomBytes,
      source,
      inTurn,
      onDefect: () => {
        throw new Error("a defect");
      },
    });
    await eventually("a look without the host", () => looks > 1 || undefined);
    expect(asked).toEqual([]);
    const decisions = hub.hub.decisions();
    await feed.poll(null, { takenOverPulls: true });
    expect(hub.hub.decisions()).toBe(decisions);
    const before = looks;
    await eventually(
      "the offer, or enough looks without one",
      () => asked.length > 0 || looks > before + 20 || undefined,
    );
    await loop?.[Symbol.asyncDispose]();
    expect(asked).toEqual([pull]);
  },
);

/** The pickup of issues with the label, of which the Hub has read these. */
async function pickupsOf(
  {
    reads,
    hub,
    scratch,
    source,
    inTurn,
  }: Awaited<ReturnType<typeof openOffers>>,
  numbers: readonly number[],
) {
  const label = "pickup";
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: Number(variables.number),
      url: `https://forge.example/${REPO}/issues/${variables.number}`,
      labels: list([{ name: label }]),
    }),
  );
  for (const number of numbers)
    expect(
      await reads.refresher.refresh({
        partition: PARTITION,
        target: issueTarget(String(REPO_ID), String(number)),
      }),
    ).toEqual({ kind: "refreshed" });
  const { evaluate } = createPickups({
    storage: hub.hub,
    clock: { wallMs: scratch.clock.now, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source,
    label,
    inTurn,
  });
  return () => evaluate(new AbortController().signal);
}

test("marked issues that wait for an absent host are looked at again", async () => {
  const { offers, hosts } = await twoHosts();
  await using _offers = offers;
  const evaluate = await pickupsOf(offers, [12]);
  const [first] = hosts;
  if (!first) throw new Error("two hosts");
  // A host that asks for its feed is no decision, so only the clock tells.
  expect(await evaluate()).toBe(offers.scratch.clock.now() + 60_000);
  await first.feed.poll(null);
  await evaluate();
  expect((await first.feed.poll(null)).events).toHaveLength(1);
});

test("offers of different passes never share the last free slot", async () => {
  const { offers, hosts } = await twoHosts();
  await using _offers = offers;
  const evaluate = await pickupsOf(offers, [12]);
  const [only] = hosts;
  if (!only) throw new Error("two hosts");
  await only.feed.poll(null);
  let other: Promise<unknown> | undefined;
  offers.reads.answer("JigBase", () => {
    // A command takes the slot while the pickup reads the base branch.
    other ??= offers.dispatch({ repo: REPO, number: "13" });
    return baseAnswer();
  });
  await evaluate();
  expect(await other).toMatchObject({ workId: expect.any(String) });
  expect((await only.feed.poll(null)).events).toHaveLength(1);
});

test("a refusal to end lapsed attempts is reported", async () => {
  let defects = 0;
  const loop = startLapses({
    storage: {
      lapseAttempts: async () => ({ ok: false, code: "recovery-paused" }),
    } as never,
    clock: {
      sleep: async () => {
        await Bun.sleep(1);
        return "elapsed" as const;
      },
    },
    onLapse: () => undefined,
    onDefect: () => {
      defects += 1;
    },
  });
  await eventually("the defect", () => defects || undefined);
  await loop[Symbol.asyncDispose]();
});

test("a pickup is offered to a host with pickup room before one with more free slots", async () => {
  const { offers, hosts, idOf } = await twoHosts(SCOPE, 3);
  await using _offers = offers;
  const [first, second] = hosts;
  if (!first || !second) throw new Error("two hosts");
  for (const { feed } of hosts) await feed.poll(null);
  await reportCapacity({ ...offers, host: first.host }, 3, [], 1, {
    usableSlots: 3,
    stageSlots: { pickup: 0, repair: 3, followup: 3, review: 3 },
  });
  await reportCapacity({ ...offers, host: second.host }, 1, [], 1, {
    usableSlots: 1,
    stageSlots: { pickup: 1, repair: 1, followup: 1, review: 1 },
  });
  const offered = await offers.dispatch(ISSUE);
  expect(offered.hostId).toBe(idOf(second));
});

test("a pickup waits when every host has reached its pickup cap, and starts once one ends", async () => {
  const { offers, hosts, idOf } = await twoHosts(SCOPE, 3, 3);
  await using _offers = offers;
  for (const [index, side] of hosts.entries()) {
    await side.feed.poll(null);
    await reportCapacity({ ...offers, host: side.host }, 3, [], 1, {
      usableSlots: 3,
      stageSlots: { pickup: 1, repair: 3, followup: 3, review: 3 },
    });
    const issue = { repo: REPO, number: String(12 + index) };
    expect(await offers.dispatch(issue)).toMatchObject({ hostId: idOf(side) });
    expect(
      await claim(
        { ...offers, host: side.host },
        await side.feed.poll(null),
        `stage-lease-${index}`,
      ),
    ).toMatchObject({ ok: true });
  }
  const waiting = { repo: REPO, number: "14" };
  await expect(offers.dispatch(waiting)).rejects.toMatchObject({
    code: "hosts-busy",
    message: "no host can take a pickup now",
  });
  const [first] = hosts;
  if (!first) throw new Error("two hosts");
  expect(
    await offers.hub.hub.releaseLease({
      hostId: idOf(first),
      authorityGeneration: 1,
      workId: WORK_ID,
      attempt: 1,
      leaseId: "stage-lease-0",
      reason: "completed",
      nowMs: offers.scratch.clock.now(),
      id: "released-stage-lease",
    }),
  ).toMatchObject({ ok: true });
  expect(await offers.dispatch(waiting)).toMatchObject({ hostId: idOf(first) });
});

test("an offer a host may still claim takes the room of its stage", async () => {
  const { offers, hosts, idOf } = await twoHosts(SCOPE, 3);
  await using _offers = offers;
  const [first, second] = hosts;
  if (!first || !second) throw new Error("two hosts");
  for (const { feed } of hosts) await feed.poll(null);
  await reportCapacity({ ...offers, host: first.host }, 3, [], 1, {
    usableSlots: 3,
    stageSlots: { pickup: 1, repair: 3, followup: 3, review: 3 },
  });
  await reportCapacity({ ...offers, host: second.host }, 0, [], 1, {
    usableSlots: 0,
    stageSlots: { pickup: 0, repair: 0, followup: 0, review: 0 },
  });
  expect(await offers.dispatch(ISSUE)).toMatchObject({ hostId: idOf(first) });
  await expect(
    offers.dispatch({ repo: REPO, number: "13" }),
  ).rejects.toMatchObject({ code: "hosts-busy" });
});

async function reportCapacity(
  { hub, scratch, host }: Awaited<ReturnType<typeof openOffers>>,
  availableSlots: number,
  accountWalls: readonly {
    provider: string;
    state: string;
    resetsAtMs: number;
  }[],
  hostSampleSeq = 1,
  capacity = {},
) {
  const reply = await signedBy(
    host.state.current(),
    hub.pin,
    scratch.clock,
    "/v1/status",
    {
      kind: "host.status",
      v: 1,
      id: `status-${hostSampleSeq}`,
      payload: {
        hostSampleSeq,
        sampledAtMs: scratch.clock.now(),
        availableSlots,
        activeAttempts: 0,
        degraded: availableSlots === 0 || accountWalls.length > 0,
        accountWalls,
        ...capacity,
      },
    },
  )();
  expect(reply).toMatchObject({ status: 200, kind: "host.status.recorded" });
}

test("usable slots count claims immediately and free a place for a held proposal", async () => {
  const { offers, hosts, idOf } = await twoHosts(SCOPE, 3);
  await using _offers = offers;
  const [first, second] = hosts;
  if (!first || !second) throw new Error("two hosts");
  const { hub, scratch, feed } = offers;
  for (const { feed } of hosts) await feed.poll(null);
  await reportCapacity(offers, 3, [], 1, { usableSlots: 1 });
  expect(await offers.dispatch(ISSUE)).toMatchObject({ hostId: idOf(first) });
  const served = await feed.poll(null);
  const [event] = served.events;
  if (event?.kind !== "work.offered") throw new Error("no offer");
  expect(await claim(offers, served, "lease-capacity")).toMatchObject({
    ok: true,
  });

  // Even a newly delivered sample may have been taken before the claim.
  await reportCapacity(offers, 3, [], 2, { usableSlots: 1 });
  expect(await offers.dispatch({ repo: REPO, number: "13" })).toMatchObject({
    hostId: idOf(second),
  });
  await expect(offers.dispatch({ repo: REPO, number: "14" })).rejects.toEqual(
    refusal("hosts-busy"),
  );
  expect(
    await hub.hub.recordWorkResult({
      hostId: idOf(first),
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      id: "proposal-capacity",
      result: {
        idempotencyKey: "proposal-capacity",
        workId: WORK_ID,
        attempt: 1,
        leaseId: "lease-capacity",
        resultKind: "proposal",
        outcome: "proposed",
        evidenceRevision: event.payload.evidenceRevision,
        patchDigest: `sha256:${"7".repeat(64)}`,
        approvalId: "ask-capacity",
        completedAtMs: scratch.clock.now(),
      },
    }),
  ).toMatchObject({ ok: true });
  const pick = () => hostChoice(hub.hub, scratch.clock.now()).pick(REPO);
  expect(pick()).toMatchObject({ host: { hostId: idOf(first) } });
  await hub.restart();
  for (const { feed } of hosts) await feed.poll(null);
  expect(pick()).toMatchObject({ host: { hostId: idOf(first) } });
  const firstLoad = hub.hub.hostLoads(hub.hub.enrollments()).get(idOf(first));
  expect(firstLoad).toMatchObject({
    held: 1,
    running: 0,
    capacity: { usableSlots: 1 },
  });
});

test("a lone host's reported zero usable slots prevent pickup until it resumes", async () => {
  await using offers = await openOffers();
  await offers.host.join({ ...request, scope: SCOPE, totalSlots: 3 });
  await offers.feed.poll(null);
  const evaluate = await pickupsOf(offers, [12, 13]);
  await reportCapacity(offers, 3, [], 1, {
    usableSlots: 0,
    limitedBy: "paused",
  });
  await evaluate();
  expect((await offers.feed.poll(null)).events).toEqual([]);
  await reportCapacity(offers, 3, [], 2, { usableSlots: 1 });
  await evaluate();
  expect((await offers.feed.poll(null)).events).toHaveLength(1);
});

test("a host reporting a pause gets no work and can take offers again after resume", async () => {
  const { offers, hosts } = await twoHosts(SCOPE, 3);
  await using _offers = offers;
  for (const { feed } of hosts) await feed.poll(null);
  await reportCapacity(offers, 0, []);
  expect(await offers.dispatch(ISSUE)).toMatchObject({
    hostId: hosts[1]?.host.state.current().hostId,
  });
  await reportCapacity(offers, 3, [], 2);
  expect(await offers.dispatch({ repo: REPO, number: "13" })).toMatchObject({
    hostId: offers.host.state.current().hostId,
  });
});

test("exhausted runners cannot fill the host's unused enrollment slots with offers", async () => {
  const { offers, hosts } = await twoHosts(SCOPE, 3);
  await using _offers = offers;
  for (const { feed } of hosts) await feed.poll(null);
  await reportCapacity(offers, 1, [
    {
      provider: "exhausted-runner",
      state: "exhausted",
      resetsAtMs: offers.scratch.clock.now() + 3_600_000,
    },
  ]);
  await offers.dispatch(ISSUE);
  await offers.dispatch({ repo: REPO, number: "13" });
  await expect(offers.dispatch({ repo: REPO, number: "14" })).rejects.toEqual(
    refusal("hosts-busy"),
  );
});

test.each([true, false])(
  "an ignored offer and a concurrent claim leave exactly one owner (deadline passed: %s)",
  async (expired) => {
    const { offers, hosts, byOffer, idOf } = await twoHosts(SCOPE, 3);
    await using _offers = offers;
    const evaluate = await pickupsOf(offers, [12]);
    for (const { feed } of hosts) await feed.poll(null);
    await evaluate();
    const served = await offers.feed.poll(null);
    expect(served.events).toHaveLength(1);
    const [first, second] = byOffer(offers.host.state.current().hostId);
    if (!first || !second) throw new Error("two hosts");
    offers.scratch.advance(expired ? 60_000 : 59_999);

    const [original] = await Promise.all([
      claim(offers, served, "original-lease"),
      evaluate(),
    ]);
    const replacement = await second.feed.poll(null);
    if (expired) {
      expect(original.ok).toBe(false);
      expect(replacement.events).toHaveLength(1);
      expect(
        await claim({ ...offers, host: second.host }, replacement, "new-lease"),
      ).toMatchObject({ ok: true, value: { attempt: 1 } });
    } else {
      expect(original).toMatchObject({ ok: true, value: { attempt: 1 } });
      expect(replacement.events).toEqual([]);
    }
    expect(offers.hub.hub.lastHostOf(WORK_ID)).toBe(
      idOf(expired ? second : first),
    );
    expect((await first.feed.poll(null)).events).toEqual([]);
    expect((await second.feed.poll(null)).events).toEqual([]);
  },
);

function providersFor(
  stages: Partial<
    Record<"pickup" | "repair" | "review" | "followup", AccountBudgetProvider[]>
  >,
) {
  return [
    { repo: REPO, pickup: [], repair: [], review: [], followup: [], ...stages },
  ];
}

test("an explicit pickup goes only to a host with a provider the base branch allows", async () => {
  const { offers, hosts, idOf } = await twoHosts(SCOPE, 3);
  await using _offers = offers;
  const [first, second] = hosts;
  if (!first || !second) throw new Error("two hosts");
  for (const { feed } of hosts) await feed.poll(null);
  const { reads } = offers;
  reads.answer("JigBase", ({ variables }) => {
    const restricted = variables.policy === "refs/heads/main:.config/jig.yaml";
    return baseAnswer(
      undefined,
      {
        isTruncated: false,
        text: restricted
          ? "dispatch: {allowed_providers: [openai]}"
          : "dispatch: {}",
      },
      { target: { oid: "a".repeat(40) } },
    );
  });
  const [repository] = offers.source.repositories;
  if (!repository) throw new Error("a configured repository");
  for (const [side, provider, slots] of [
    [first, "anthropic", 3],
    [second, "openai", 1],
  ] as const)
    await reportCapacity({ ...offers, host: side.host }, slots, [], 1, {
      runnerProviderRoutes: providersFor({ pickup: [provider] }),
    });
  await expect(
    offers.dispatch(ISSUE, {
      repositories: [{ ...repository, baseBranch: "main" }],
    }),
  ).resolves.toMatchObject({ hostId: idOf(second) });
  expect((await first.feed.poll(null)).events).toEqual([]);
  expect((await second.feed.poll(null)).events).toMatchObject([
    { kind: "work.offered", payload: { allowedProviders: ["openai"] } },
  ]);
});

test.each([
  ["review", startRounds, "roundsToOffer", "offerRound"],
  ["followup", startFollowups, "followupsToOffer", "offerFollowup"],
] as const)(
  "a %s is offered only to a host with an allowed runner for that stage",
  async (stage, start, due, offer) => {
    const { offers, hosts, idOf } = await twoHosts(SCOPE, 3);
    await using _offers = offers;
    const [first, second] = hosts;
    if (!first || !second) throw new Error("two hosts");
    const { hub, scratch, reads, source, inTurn } = offers;
    reads.answer("JigBase", () =>
      baseAnswer(undefined, {
        isTruncated: false,
        text: "dispatch: {allowed_providers: [openai]}",
      }),
    );
    for (const { feed } of hosts) await feed.poll(null);
    await reportCapacity({ ...offers, host: first.host }, 3, [], 1, {
      runnerProviderRoutes: providersFor({
        [stage]: ["anthropic"],
        pickup: ["openai"],
      }),
    });
    await reportCapacity({ ...offers, host: second.host }, 1, [], 1, {
      runnerProviderRoutes: providersFor({ [stage]: ["openai"] }),
    });

    const workId = "pull:github.com:1001:41";
    const asked: { workId: string; hostId: string }[] = [];
    const storage = {
      ...hub.hub,
      [due]: () => (asked.length ? [] : [workId]),
      [offer]: async (terms: (typeof asked)[number]) => {
        asked.push(terms);
        return { ok: true, changed: true } as const;
      },
      roundStage: () => "review",
      lastHostOf: () => idOf(first),
    } as typeof hub.hub;
    await using _loop = start({
      storage,
      clock: {
        wallMs: scratch.clock.now,
        sleep: async (_ms, signal) => {
          if (!signal?.aborted) await Bun.sleep(1);
          return "elapsed" as const;
        },
      },
      random: randomBytes,
      source,
      inTurn,
      onDefect: () => {
        throw new Error("a defect");
      },
    });
    await eventually(`the ${offer}`, () => asked[0]);
    expect(asked).toEqual([
      expect.objectContaining({
        workId,
        hostId: idOf(second),
        allowedProviders: ["openai"],
      }),
    ]);
  },
);
