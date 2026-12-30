// Scope: the record that stays of a wait for a host with a free slot, as the
// loops that look for a host and the offers themselves end it.
import { randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import { offerToHost } from "../../packages/hub/src/program/host-choice.ts";
import type { RetryTurns } from "../../packages/hub/src/program/retry-turns.ts";
import type { HostLoad } from "../../packages/hub/src/storage/host-load.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import type { DeclineReason } from "../../packages/hub/src/storage/offer-declines.ts";
import {
  type PlaceNotes,
  placeNotes,
} from "../../packages/hub/src/storage/place-waits.ts";
import type { IssueSource } from "../../packages/hub/src/program/issue-offers.ts";
import { startFollowups } from "../../packages/hub/src/program/followups.ts";
import { startRounds } from "../../packages/hub/src/program/rounds.ts";
import { databaseAt } from "../design/hub-storage-fixture.ts";
import { policyBlob } from "../design/hub-storage-older-base-fixture.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { request, signedBy } from "./hub-enrollment-fixture.ts";
import { BASE } from "./hub-intake-fixture.ts";
import {
  claim,
  openOffers,
  REPO,
  SCOPE,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { baseAnswer, outage } from "./hub-read-fixture.ts";
import { pullOnHub, ROUND } from "./hub-rounds-fixture.ts";
import { pickupsOf, twoHosts, unreadable } from "./hub-two-hosts-fixture.ts";

const LEASE_MS = 60_000;

/** What stays of the waits for a free place: the work, and the time. */
function placeWaits({
  hub,
}: {
  readonly hub: { readonly config: { readonly databasePath: string } };
}) {
  using db = databaseAt(hub.config.databasePath);
  return db
    .query<{ entity: string; since: number; until: number; body: string }, []>(
      `SELECT entity,json_extract(body,'$.sinceMs') AS since,
        occurred_ms AS until,body FROM event_record WHERE family='ended-wait'`,
    )
    .all()
    .map(({ entity, since, until, body }) => {
      const { cut, ...rest } = JSON.parse(body);
      expect(rest).toEqual({
        reason: "place",
        sinceMs: Number(since),
        version: 1,
      });
      return [
        entity,
        Number(until) - Number(since),
        ...(cut === true ? ["cut"] : []),
      ];
    });
}

test("an issue that waited for a free place keeps when, once its offer is made", async () => {
  const { offers, hosts, idOf } = await twoHosts();
  await using _offers = offers;
  const { hub, scratch } = offers;
  const evaluate = await pickupsOf(offers, [14]);
  await evaluate();
  for (const [index, side] of hosts.entries()) {
    await side.feed.poll(null);
    await offers.dispatch({ repo: REPO, number: String(12 + index) });
  }
  const pass = async (ms: number) => {
    scratch.advance(ms);
    for (const { feed } of hosts) await feed.poll(null);
  };
  await evaluate();
  await pass(60_000);
  await evaluate();
  expect(placeWaits(offers)).toEqual([]);
  // The host that holds issue 12 claims it and gives its slot back.
  for (const side of hosts) {
    const served = await side.feed.poll(null);
    const claimed = await claim(
      { ...offers, host: side.host },
      served,
      `lease-${idOf(side)}`,
      LEASE_MS,
    );
    const [event] = served.events;
    if (event?.kind !== "work.offered" || event.payload.workId !== WORK_ID)
      continue;
    expect(claimed).toMatchObject({ ok: true });
    expect(
      await hub.hub.releaseLease({
        hostId: idOf(side),
        authorityGeneration: 1,
        workId: WORK_ID,
        attempt: 1,
        leaseId: `lease-${idOf(side)}`,
        reason: "completed",
        nowMs: scratch.clock.now(),
        id: "released",
      }),
    ).toMatchObject({ ok: true });
  }
  await pass(30_000);
  // The offer itself ends the wait, also one that a person asked for.
  await offers.dispatch({ repo: REPO, number: "14" });
  // No host was connected at the first look, which is no wait for a place.
  const kept = [[WORK_ID.replace(/12$/, "14"), 90_000]];
  expect(placeWaits(offers)).toEqual(kept);
  await evaluate();
  expect(placeWaits(offers)).toEqual(kept);
});

const PULL = "pull:github.com:1001:41";
const OWED = "pull:github.com:1001:55";
type Storage = Awaited<ReturnType<typeof openOffers>>["hub"]["hub"];

/** One look of a loop, with what this look changes of the Hub around it. */
async function oneLook(
  loop: "pickups" | "rounds" | "followups",
  offers: Awaited<ReturnType<typeof openOffers>>,
  source: IssueSource,
  changed: Partial<Storage> = {},
) {
  const { hub, scratch, inTurn } = offers;
  if (loop === "pickups") {
    const storage = { ...hub.hub, ...changed };
    const evaluate = await pickupsOf(
      { ...offers, source, hub: { ...hub, hub: storage } } as typeof offers,
      [14],
    );
    await evaluate();
    return;
  }
  let isSettled = false;
  const { keepPlaceWaits } = hub.hub;
  const storage: Storage = {
    ...hub.hub,
    ...changed,
    roundsToOffer: () => [PULL],
    followupsToOffer: () => [OWED],
    keepPlaceWaits: async (...kept) => {
      const stored = await keepPlaceWaits(...kept);
      isSettled = true;
      return stored;
    },
  };
  const start = loop === "rounds" ? startRounds : startFollowups;
  await using _loop = start({
    storage,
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
  await eventually("a look", () => isSettled || undefined);
}

/** The waits that stand, with their start. */
function standing({
  hub,
}: {
  readonly hub: Parameters<typeof placeWaits>[0]["hub"];
}) {
  using db = databaseAt(hub.config.databasePath);
  return db
    .query<{ entity: string; since: number }, []>(
      "SELECT entity,occurred_ms AS since FROM event_record WHERE family='place-wait'",
    )
    .all()
    .map(({ entity, since }) => [entity, Number(since)]);
}

const refused = { ok: false, code: "stale-evidence" } as const;

test.each([
  ["pickups", WORK_ID.replace(/12$/, "14")],
  ["rounds", PULL],
  ["followups", OWED],
] as const)(
  "looks of the %s that can't tell whether the work waits leave its wait as it is",
  async (loop, work) => {
    const { offers, hosts } = await twoHosts();
    await using _offers = offers;
    const { hub, scratch, source } = offers;
    for (const [index, { feed }] of hosts.entries()) {
      await feed.poll(null);
      await offers.dispatch({ repo: REPO, number: String(12 + index) });
    }
    await oneLook(loop, offers, source);
    const since = scratch.clock.now();
    const before = [[work, since]];
    expect(standing(offers)).toEqual(before);

    const { hostLoads } = hub.hub;
    /** Both hosts have room, but the Hub can't make the offer now. */
    const free: Partial<Storage> = {
      hostLoads: (enrolled) =>
        new Map(
          [...hostLoads(enrolled)].map(([hostId, load]) => [
            hostId,
            { ...load, held: 0, running: 0, waiting: 0 },
          ]),
        ),
      offerWork: async () => refused,
      offerRound: async () => refused,
      offerFollowup: async () => refused,
    };
    const looks = [...unreadable(source), source].map(
      (seen) => [seen, free] as const,
    );
    for (const [seen, changed] of looks) {
      scratch.advance(30_000);
      for (const { feed } of hosts) await feed.poll(null);
      await oneLook(loop, offers, seen, changed);
      expect(placeWaits(offers)).toEqual([]);
      expect(standing(offers)).toEqual(before);
    }
    // After a restart no host has asked for work yet.
    scratch.advance(30_000);
    await hub.restart();
    await oneLook(loop, offers, source);
    expect(placeWaits(offers)).toEqual([]);
    expect(standing(offers)).toEqual(before);
    // None comes back, so nobody knows when the wait ended.
    scratch.advance(420_000);
    await oneLook(loop, offers, source);
    expect(placeWaits(offers)).toEqual([[work, 0, "cut"]]);
    expect(standing(offers)).toEqual([]);
  },
);

test("the offer of a round ends its wait for a free place", async () => {
  await using on = await pullOnHub();
  await on.read({ "thread-1": 1 });
  const look = { waiting: [ROUND], paused: [] };
  expect(await on.hub.hub.keepPlaceWaits("rounds", look)).toMatchObject({
    changed: true,
  });
  on.scratch.advance(1_000);
  expect(await on.offer()).toMatchObject({ ok: true });
  expect(placeWaits(on)).toEqual([[ROUND, 1_000]]);
});

interface Capacity {
  readonly usableSlots: number;
  readonly limitedBy?: string;
}

/** One host with one slot. Issue 12 takes the slot, and issue 14 is marked. */
async function oneHost(given?: Capacity) {
  let slots = given;
  const offers = await openOffers();
  const { host, hub, scratch, feed } = offers;
  await host.join({ ...request, scope: SCOPE, totalSlots: 1 });
  const { hostId } = host.state.current();
  let sample = 0;
  /** The host asks for its feed and says what it can take, as it does now. */
  const present = async (ms: number) => {
    scratch.advance(ms);
    const served = await feed.poll(null);
    if (!slots) return served;
    sample += 1;
    const report = await signedBy(
      host.state.current(),
      hub.pin,
      scratch.clock,
      "/v1/status",
      {
        kind: "host.status",
        v: 1,
        id: `status-${sample}`,
        payload: {
          hostSampleSeq: sample,
          sampledAtMs: scratch.clock.now(),
          availableSlots: 1,
          activeAttempts: 0,
          degraded: false,
          accountWalls: [],
          ...slots,
          stageSlots: { pickup: 1, repair: 1, followup: 1, review: 1 },
        },
      },
    )();
    expect(report).toMatchObject({ status: 200 });
    return served;
  };
  const evaluate = await pickupsOf(offers, [14]);
  await present(0);
  await offers.dispatch({ repo: REPO, number: "12" });
  const served = await present(0);
  expect(await claim(offers, served, "lease-12", 600_000)).toMatchObject({
    ok: true,
  });
  return {
    says(capacity: Capacity) {
      slots = capacity;
    },
    offers,
    evaluate,
    present,
    async free() {
      expect(
        await hub.hub.releaseLease({
          hostId,
          authorityGeneration: 1,
          workId: WORK_ID,
          attempt: 1,
          leaseId: "lease-12",
          reason: "completed",
          nowMs: scratch.clock.now(),
          id: "released",
        }),
      ).toMatchObject({ ok: true });
    },
    offered: async () => (await feed.poll(null)).events.length,
    [Symbol.asyncDispose]: () => offers[Symbol.asyncDispose](),
  };
}

test("a single host that says it is full gives the same record", async () => {
  await using on = await oneHost({ usableSlots: 1 });
  await on.evaluate();
  const before = await on.offered();
  for (let n = 0; n < 9; n += 1) {
    await on.present(60_000);
    await on.evaluate();
  }
  // It had no offer that it could not take.
  expect(await on.offered()).toBe(before);
  expect(placeWaits(on.offers)).toEqual([]);
  await on.free();
  await on.present(5_000);
  await on.evaluate();
  expect(await on.offered()).toBe(before + 1);
  expect(placeWaits(on.offers)).toEqual([
    [WORK_ID.replace(/12$/, "14"), 545_000],
  ]);
});

test("a single host of an older release that names no slots is offered work at once, and no wait is kept", async () => {
  await using on = await oneHost();
  const before = await on.offered();
  await on.evaluate();
  expect(await on.offered()).toBe(before + 1);
  await on.free();
  await on.present(5_000);
  await on.evaluate();
  expect(placeWaits(on.offers)).toEqual([]);
});

test.each([
  ["paused", true],
  // So says a host that was paused while its work still ran.
  ["draining", true],
  ["disk", false],
  ["accounts", false],
])(
  "a single host without a slot because of %s: that is a pause %p",
  async (limitedBy, isPause) => {
    await using on = await oneHost({ usableSlots: 1 });
    await on.evaluate();
    await on.present(60_000);
    await on.evaluate();
    on.says({ usableSlots: 0, limitedBy });
    await on.free();
    for (let n = 0; n < 3; n += 1) {
      await on.present(60_000);
      await on.evaluate();
    }
    const work = WORK_ID.replace(/12$/, "14");
    expect(placeWaits(on.offers)).toEqual(isPause ? [[work, 0, "cut"]] : []);
    // The pause ends, and the machine is still full for a while.
    on.says({ usableSlots: 0 });
    await on.present(60_000);
    await on.evaluate();
    on.says({ usableSlots: 1 });
    await on.present(60_000);
    await on.evaluate();
    // The offer ends the wait that still stands, and a pause left none.
    expect(placeWaits(on.offers)).toEqual([
      isPause ? [work, 0, "cut"] : [work, 360_000],
    ]);
    expect(standing(on.offers)).toEqual([]);
  },
);

type Provider = "openai" | "anthropic";

/** Two hosts with a runner of one provider each, and issue 14, marked for
 * pickup, in a repository with these settings. */
async function mixedHosts(settings: string, labels: readonly string[] = []) {
  const { offers, hosts } = await twoHosts();
  const { hub, scratch, source, reads } = offers;
  const states: [[Provider, Capacity], [Provider, Capacity]] = [
    ["openai", { usableSlots: 0 }],
    ["anthropic", { usableSlots: 0 }],
  ];
  let sample = 0;
  const present = async (ms = 60_000) => {
    scratch.advance(ms);
    sample += 1;
    for (const [index, { host, feed }] of hosts.entries()) {
      const [provider, slots] = states[index] ?? states[0];
      await feed.poll(null);
      const report = signedBy(
        host.state.current(),
        hub.pin,
        scratch.clock,
        "/v1/status",
        {
          kind: "host.status",
          v: 1,
          id: `mixed-${index}-${sample}`,
          payload: {
            hostSampleSeq: sample,
            sampledAtMs: scratch.clock.now(),
            availableSlots: 1,
            activeAttempts: 0,
            degraded: false,
            accountWalls: [],
            ...slots,
            stageSlots: { pickup: 1, repair: 1, followup: 1, review: 1 },
            runnerProviderRoutes: [
              {
                repo: REPO,
                pickup: [provider],
                repair: [provider],
                followup: [provider],
                review: [provider],
              },
            ],
          },
        },
      );
      expect(await report()).toMatchObject({ status: 200 });
    }
  };
  const [repository] = source.repositories;
  if (!repository) throw new Error("no repository");
  const evaluate = await pickupsOf(offers, [14], labels);
  return {
    offers,
    says(index: 0 | 1, capacity: Capacity) {
      states[index][1] = capacity;
    },
    settings(text: string) {
      reads.answer("JigBase", () => baseAnswer(BASE, policyBlob(text)));
    },
    /** Any loop's read of the settings, as before an offer. */
    async read(text = settings) {
      this.settings(text);
      return (await source.reader.base(repository)).ok;
    },
    async look(ms?: number) {
      await present(ms);
      await evaluate();
    },
    [Symbol.asyncDispose]: () => offers[Symbol.asyncDispose](),
  };
}
const MARKED = WORK_ID.replace(/12$/, "14");

test.each(["epic", "hitl", "hitl:legal", "manual-ops"])(
  "an issue marked %s waits for no place while every host is full",
  async (label) => {
    await using on = await mixedHosts("{}", [label]);
    expect(await on.read()).toBe(true);
    await on.look();
    await on.look();
    expect(standing(on.offers)).toEqual([]);
    // Nor afterwards, once a host has room and it still gets no offer.
    on.says(0, { usableSlots: 1 });
    await on.look();
    await on.look(480_000);
    expect(placeWaits(on.offers)).toEqual([]);
    expect(standing(on.offers)).toEqual([]);
  },
);

test("work that no connected host is allowed to do waits for no place", async () => {
  await using on = await mixedHosts("dispatch: {allowed_providers: [google]}");
  expect(await on.read()).toBe(true);
  await on.look();
  await on.look();
  expect(standing(on.offers)).toEqual([]);
});

test("a pause of the only host that may do the work is no wait, though another one is full", async () => {
  await using on = await mixedHosts("dispatch: {allowed_providers: [openai]}");
  expect(await on.read()).toBe(true);
  await on.look();
  const since = on.offers.scratch.clock.now();
  expect(standing(on.offers)).toEqual([[MARKED, since]]);
  on.says(0, { usableSlots: 0, limitedBy: "paused" });
  await on.look();
  // The pause ends the wait that stood, where it was noted.
  expect(placeWaits(on.offers)).toEqual([[MARKED, 0, "cut"]]);
  await on.look();
  on.says(0, { usableSlots: 1 });
  await on.look();
  expect(placeWaits(on.offers)).toEqual([[MARKED, 0, "cut"]]);
  expect(standing(on.offers)).toEqual([]);
});

test("settings that can't be honored, or that nobody read yet, begin no wait", async () => {
  await using on = await mixedHosts("{}");
  // Every host has been full since the Hub started.
  await on.look();
  expect(standing(on.offers)).toEqual([]);
  expect(await on.read()).toBe(true);
  await on.look();
  const before = [[MARKED, on.offers.scratch.clock.now()]];
  expect(standing(on.offers)).toEqual(before);
  expect(await on.read("dispatch: {allowed_providers: openai}")).toBe(false);
  // Nobody sees it wait any more, so the wait ends where it was last noted.
  await on.look(480_000);
  expect(placeWaits(on.offers)).toEqual([[MARKED, 0, "cut"]]);
  expect(standing(on.offers)).toEqual([]);
  // What only fails to be read changes nothing of what is known.
  expect(await on.read()).toBe(true);
  on.offers.reads.answer("JigBase", () => outage);
  const [repository] = on.offers.source.repositories;
  expect(
    repository && (await on.offers.source.reader.base(repository)).ok,
  ).toBe(false);
  await on.look();
  expect(standing(on.offers)).toEqual([
    [MARKED, on.offers.scratch.clock.now()],
  ]);
});

/** What a look finds that a retry which nobody looked at yet keeps back, or
 * not, with two hosts without a free slot in these states. */
async function foundWith(
  [first, second]: readonly [HostState, HostState],
  defers = false,
) {
  const states = new Map([
    ["first", first],
    ["second", second],
  ]);
  const hostIds = [...states.keys()];
  const enrolled = hostIds.map((hostId) => ({
    hostId,
    role: "dispatcher",
    status: "active",
    totalSlots: 1,
    scope: { repositories: [REPO] },
    grantExpiresAtMs: Infinity,
  }));
  const zero = { pickup: 0, repair: 0, followup: 0, review: 0 };
  const loads = hostIds.map((hostId) => {
    const isFree = states.get(hostId) === "free";
    const load: HostLoad = {
      ready: true,
      held: 0,
      running: 0,
      waiting: 0,
      stageRunning: zero,
      stageWaiting: zero,
      isPaused: states.get(hostId) === "paused",
      capacity: {
        availableSlots: 1,
        activeAttempts: 0,
        usableSlots: isFree ? 1 : 0,
      },
    };
    return [hostId, load] as const;
  });
  const declines = new Map(
    [...states].filter(([, state]) => DECLINES.has(state)),
  );
  const storage = {
    enrollments: () => enrolled,
    hostLoads: () => new Map(loads),
    feedAskedAt: () => 0,
    expiredOfferTurns: () => new Map(),
    declinedHosts: () => declines,
    hasAnswers: () => false,
  };
  const retries = {
    defers: () => defers,
    ahead: () => [],
    tried: () => undefined,
  };
  const places = placeNotes();
  await offerToHost(
    {
      storage: storage as unknown as RecoveredHubStorage,
      clock: { wallMs: () => 0 },
      inTurn: (run) => run(),
    },
    { repo: REPO, workId: WORK_ID },
    async () => ({ ok: true }),
    retries as unknown as RetryTurns,
    places,
  );
  return places;
}

type HostState = "free" | "full" | "paused" | DeclineReason;
const DECLINES: ReadonlySet<HostState> = new Set([
  "no-capacity",
  "draining",
  "tool-mismatch",
]);

const names = { waiting: [WORK_ID] };
const isPause = { paused: [WORK_ID] };
test.each<[HostState, HostState, Partial<PlaceNotes>]>([
  ["full", "full", names],
  ["paused", "full", names],
  ["full", "paused", names],
  ["draining", "full", names],
  ["no-capacity", "paused", names],
  ["paused", "paused", isPause],
  ["paused", "draining", isPause],
  // The other machine can't take this work at all.
  ["tool-mismatch", "paused", isPause],
  ["tool-mismatch", "full", names],
  ["tool-mismatch", "tool-mismatch", {}],
  ["paused", "free", {}],
])("work beside two machines that are %s and %s", async (a, b, found) => {
  expect(await foundWith([a, b])).toEqual({ ...placeNotes(), ...found });
});

test.each<[HostState, Partial<PlaceNotes>]>([
  ["free", names],
  ["full", names],
  ["paused", isPause],
  ["tool-mismatch", {}],
])(
  "work that lets a retry go first beside machines that are %s",
  async (state, found) => {
    expect(await foundWith([state, state], true)).toEqual({
      ...placeNotes(),
      ...found,
    });
  },
);
