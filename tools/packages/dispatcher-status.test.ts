// Scope: what the host tells the Hub of its slots and when it says so again,
// and the form its results take for a Hub that is older than the host.
import { describe, expect, test } from "bun:test";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import type { HostConfig } from "../../packages/dispatcher/src/host/config.ts";
import type { Offer } from "../../packages/dispatcher/src/host/slot.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import {
  type Grant,
  type HostHub,
  hostHub,
} from "../../packages/dispatcher/src/host/hub.ts";
import { statusReport } from "../../packages/dispatcher/src/host/status.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import { isHostStatusRequest } from "../../packages/protocol/src/contract/entry.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import type {
  HostClock,
  HostSigner,
  HubClient,
} from "../../packages/protocol/src/hub-client.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  type FeedEvents,
  makeLoopConfig,
  makeLoopHarness,
  writeLimitsHarness,
} from "./dispatcher-loop-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";

describe("what the host says of its slots", () => {
  test("names the disk and the work it holds up, and room again after it", async () => {
    const said: Parameters<HostHub["status"]>[0][] = [];
    const waits = [{ workId: "issue:12", code: "ENOSPC" }];
    const status = statusReport(
      {
        hub: {
          status: async (sample: (typeof said)[number]) => {
            said.push(sample);
          },
        } as unknown as HostHub,
        clock: { now: () => 0 } as HostClock,
        config: {
          isPaused: () => waits.length > 0,
          repositories: {},
          runners: [],
        } as unknown as HostConfig,
        log: () => undefined,
      },
      {
        counts: () => ({ totalSlots: 2, availableSlots: 1, activeAttempts: 1 }),
        capacity: () => ({ usableSlots: 2 }),
      },
      new AbortController().signal,
      {
        accounts: () => [],
        blockedUntil: () => undefined,
        diskWaits: () => waits,
      },
    );
    status.diskChanged();
    await status.ended();
    waits.pop();
    status.diskChanged();
    await status.ended();
    expect(said).toMatchObject([
      {
        availableSlots: 0,
        usableSlots: 0,
        limitedBy: "disk",
        degraded: true,
        unplacedWork: [
          {
            workId: "issue:12",
            reason: "The disk refuses to keep its result (ENOSPC)",
          },
        ],
      },
      { availableSlots: 1, usableSlots: 2, degraded: false },
    ]);
    expect(said[1]).not.toHaveProperty("limitedBy");
    expect(said[1]).not.toHaveProperty("unplacedWork");
  });

  test("is said again when the Hub refused it while the grant changed", async () => {
    const said: number[] = [];
    let isPaused = true;
    const ending = new AbortController();
    const status = statusReport(
      {
        hub: {
          status: async ({ availableSlots }: { availableSlots: number }) => {
            said.push(availableSlots);
            if (said.length === 2) throw new HubRefusal("grant-stale", "");
          },
        } as unknown as HostHub,
        clock: { now: () => 0 } as HostClock,
        config: { isPaused: () => isPaused } as HostConfig,
        log: () => undefined,
      },
      {
        counts: () => ({ totalSlots: 1, availableSlots: 1, activeAttempts: 0 }),
        capacity: () => ({ usableSlots: 1 }),
      },
      ending.signal,
    );
    status.say([]);
    await status.ended();
    isPaused = false;
    status.checkPause();
    await eventually("the resumed host's slots, again", () => said[2] === 1);
    ending.abort();
    expect(said).toEqual([0, 1, 1]);
  }, 15_000);

  function reporting(answer: (usableSlots: number) => void = () => undefined) {
    const said: number[] = [];
    const now = { ms: 0, usableSlots: 1 };
    const ending = new AbortController();
    const status = statusReport(
      {
        hub: {
          status: async ({ usableSlots }: { usableSlots: number }) => {
            said.push(usableSlots);
            answer(usableSlots);
          },
        } as unknown as HostHub,
        clock: { now: () => now.ms } as HostClock,
        config: { isPaused: () => false } as HostConfig,
        log: () => undefined,
      },
      {
        counts: () => ({ totalSlots: 1, availableSlots: 1, activeAttempts: 0 }),
        capacity: () => ({ usableSlots: now.usableSlots }),
      },
      ending.signal,
    );
    return { said, now, status, ending };
  }

  test("is repeated unchanged every 30 s, and not in between", async () => {
    const { said, now, status } = reporting();
    status.say([]);
    await status.ended();
    for (now.ms = 10_000; now.ms <= 40_000; now.ms += 10_000) {
      status.say([]);
      status.refresh();
      await status.ended();
    }
    expect(said).toEqual([1, 1]);
  });

  test("is said again when the answer to another word was lost", async () => {
    const { said, now, status, ending } = reporting((usableSlots) => {
      if (usableSlots === 0) throw new HubRefusal("internal-defect", "");
    });
    status.say([]);
    await status.ended();
    now.usableSlots = 0;
    status.say([]);
    await eventually("the word without an answer", () => said.length === 2);
    now.usableSlots = 1;
    await eventually("the word that holds", () => said[2] === 1);
    ending.abort();
  }, 15_000);
});

test("an unchanged branch push does not send a status between heartbeats", async () => {
  using scratch = enrollmentScratch();
  let paused = true;
  let nowMs = 1_766_340_000_000;
  const config = makeLoopConfig(
    scratch.directory,
    "host",
    writeLimitsHarness(scratch.directory, "push-capacity", "exit 2"),
    [
      {
        name: "claude",
        kind: "claude",
        model: "claude-sonnet-5-5",
        procedure: "pickup",
        minutes: 30,
        slots: 1,
      },
    ],
  );
  const loop = makeLoopHarness(
    { ...config, isPaused: () => paused },
    { now: () => nowMs, sleep: () => Promise.resolve() },
  );
  const stop = new AbortController();
  const done = runHost(loop.ports, stop.signal);
  const push = (streamSeq: number): FeedEvents => [
    {
      kind: "repo.default-branch-moved",
      v: 1,
      id: `event-${streamSeq}`,
      payload: {
        streamSeq,
        repo: "acme/app",
        defaultBranch: "main",
        previousSha: "a".repeat(40),
        newSha: "b".repeat(40),
        observedAtMs: nowMs,
      },
    },
  ];
  const round = async (events: FeedEvents = []) => {
    const polls = loop.polls();
    loop.tickFeed(events);
    await eventually("the next feed poll", () => loop.polls() > polls);
    // The in-process status port records requests synchronously. Drain the
    // loop's queued status work before inspecting every call.
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const sent = () => loop.statuses.map(({ availableSlots }) => availableSlots);
  try {
    await eventually("the first feed poll", () => loop.polls() > 0);
    expect(sent()).toEqual([0]);
    paused = false;
    await round(push(1));
    expect(sent()).toEqual([0, 1]);

    nowMs += 29_999;
    await round(push(2));
    expect(sent()).toEqual([0, 1]);

    nowMs += 1;
    await round();
    expect(sent()).toEqual([0, 1, 1]);

    await round(push(3));
    expect(sent()).toEqual([0, 1, 1]);
  } finally {
    stop.abort();
    await done;
  }
});

const CLAUDE = {
  name: "claude",
  kind: "claude",
  model: "claude-sonnet-5-5",
  procedure: "pickup",
  minutes: 30,
  slots: 1,
} as const;

test("a seat leaves the host's limit to others once the Hub has the result of an ended agent", () => {
  const seats = openSeats(
    { runners: [CLAUDE], limit: 1 },
    () => true,
    () => undefined,
  );
  const one = seats.take();
  // Nothing but the end of the agent makes room for another one.
  one?.proposed();
  expect(seats.take()).toBeUndefined();
  one?.agentEnded();
  expect(seats.take()).toBeUndefined();
  one?.proposed();
  one?.proposed();
  const two = seats.take();
  expect(two?.runner().name).toBe("claude");
  // The Hub still hears of both attempts.
  expect(seats.counts()).toMatchObject({
    availableSlots: 0,
    activeAttempts: 2,
  });
  one?.leave();
  one?.leave();
  expect(seats.take()).toBeUndefined();
  two?.leave();
  expect(seats.counts()).toMatchObject({
    availableSlots: 1,
    activeAttempts: 0,
  });
});

test("saved results of an earlier process leave the host's limit once the Hub has them", async () => {
  using scratch = enrollmentScratch();
  let nowMs = 1_766_340_000_000;
  const loop = makeLoopHarness(
    {
      ...makeLoopConfig(
        scratch.directory,
        "host",
        writeLimitsHarness(scratch.directory, "saved-results", "exit 2"),
        [CLAUDE],
      ),
      limit: 1,
    },
    { now: () => nowMs, sleep: () => Promise.resolve() },
  );
  const { ports } = loop;
  const tell = new Map<string, () => void>();
  const release = new Map<string, () => void>();
  const released: string[] = [];
  for (const leaseId of ["lease-1", "lease-2"])
    ports.slots.open().write({
      phase: "launched",
      offer: { workId: leaseId, target: { targetKind: "pickup" } } as Offer,
      grant: { workId: leaseId, attempt: 1, leaseId } as Grant,
    });
  const stop = new AbortController();
  const done = runHost(
    {
      ...ports,
      resume:
        ({ grant: { leaseId } }) =>
        async ({ proposed }) => {
          tell.set(leaseId, proposed);
          await new Promise<void>((resolve) => {
            release.set(leaseId, resolve);
          });
          return undefined;
        },
      hub: {
        ...ports.hub,
        renew: async ({ leaseId }: Grant) => ({
          leaseId,
          status: "work-stopped",
          stopReason: "hold",
          endsAtMs: nowMs + 300_000,
        }),
        release: async ({ leaseId }: Grant) => {
          released.push(leaseId);
          return nowMs;
        },
      } as unknown as typeof ports.hub,
    },
    stop.signal,
  );
  const counts = async () => {
    nowMs += 30_000;
    const polls = loop.polls();
    loop.tickFeed();
    await eventually("the next feed poll", () => loop.polls() > polls);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const { availableSlots, activeAttempts } = loop.statuses.at(-1) ?? {};
    return [availableSlots, activeAttempts];
  };
  try {
    await eventually("the first feed poll", () => loop.polls() > 0);
    await eventually("both results go on", () => tell.size === 2);
    expect(await counts()).toEqual([0, 2]);
    // While one of them is not at the Hub, its agent's end may be unproved.
    tell.get("lease-1")?.();
    expect(await counts()).toEqual([0, 2]);
    tell.get("lease-2")?.();
    expect(await counts()).toEqual([1, 2]);
    release.get("lease-1")?.();
    await eventually("the release", () => released.length === 1);
    expect(await counts()).toEqual([1, 1]);
  } finally {
    for (const resolve of release.values()) resolve();
    stop.abort();
    await done;
  }
});

test("a host reports usable room for every stage after stages, caps and its limit", async () => {
  const said: Record<string, unknown>[] = [];
  const ending = new AbortController();
  const seats = openSeats(
    {
      runners: [
        {
          name: "claude",
          kind: "claude",
          model: "claude-sonnet",
          procedure: "do-item",
          minutes: 45,
          slots: 2,
          stages: ["pickup", "repair"],
          stageCaps: { pickup: 1 },
        },
        {
          name: "reviewer",
          kind: "codex",
          model: "gpt-6",
          procedure: "do-item",
          minutes: 45,
          slots: 1,
          stages: ["review"],
        },
      ],
      limit: 6,
    },
    () => true,
    () => undefined,
  );
  const status = statusReport(
    {
      hub: {
        status: async (sample: Record<string, unknown>) => {
          said.push(sample);
        },
      } as unknown as HostHub,
      clock: { now: () => 0 } as HostClock,
      config: { isPaused: () => false } as HostConfig,
      log: () => undefined,
    },
    seats,
    ending.signal,
  );
  status.say([]);
  await status.ended();
  expect(said.at(-1)).toMatchObject({
    usableSlots: 3,
    stageSlots: { pickup: 1, repair: 2, followup: 0, review: 1 },
  });
  const saidBefore = said.length;
  const paused = statusReport(
    {
      hub: {
        status: async (sample: Record<string, unknown>) => {
          said.push(sample);
        },
      } as unknown as HostHub,
      clock: { now: () => 0 } as HostClock,
      config: { isPaused: () => true } as HostConfig,
      log: () => undefined,
    },
    seats,
    ending.signal,
  );
  paused.say([]);
  await paused.ended();
  expect(said.length).toBe(saidBefore + 1);
  expect(said.at(-1)).toMatchObject({
    usableSlots: 0,
    stageSlots: { pickup: 0, repair: 0, followup: 0, review: 0 },
  });
  ending.abort();
});

test("a stage has no room while other stages fill the runners that serve it", () => {
  const runner = {
    name: "claude",
    kind: "claude",
    model: "claude-sonnet",
    procedure: "do-item",
    minutes: 45,
    slots: 1,
  } as const;
  const seats = openSeats(
    {
      runners: [
        { ...runner, stages: ["pickup", "repair"] },
        { ...runner, name: "reviewer", stages: ["review"] },
      ],
      limit: 9,
    },
    () => true,
    () => undefined,
  );
  expect(seats.take(undefined, { stage: "repair" })?.runner().name).toBe(
    "claude",
  );
  expect(seats.take(undefined, { stage: "pickup" })).toBeUndefined();
  // The repair counts in its own room, and leaves none for a pickup.
  expect(seats.stageSlots()).toEqual({
    pickup: 0,
    repair: 1,
    followup: 0,
    review: 1,
  });
});

test("freeing a review seat reports newly available repair room", async () => {
  const reported: number[] = [];
  const ending = new AbortController();
  const seats = openSeats(
    {
      limit: 1,
      runners: [
        {
          name: "shared",
          kind: "claude",
          model: "claude-sonnet-5-5",
          procedure: "do-item",
          minutes: 45,
          slots: 1,
          stages: ["review", "repair"],
        },
      ],
    },
    () => true,
    () => undefined,
  );
  const review = seats.take(undefined, { stage: "review" });
  expect(review).toBeDefined();
  const status = statusReport(
    {
      hub: {
        status: async (sample: Parameters<HostHub["status"]>[0]) => {
          reported.push(sample.stageSlots?.repair ?? -1);
        },
      } as HostHub,
      clock: { now: () => 0 } as HostClock,
      config: { isPaused: () => false } as HostConfig,
      log: () => undefined,
    },
    seats,
    ending.signal,
  );
  try {
    status.say([]);
    await status.ended();
    expect(reported).toEqual([0]);
    review?.agentEnded();
    status.freed();
    await status.ended();
    expect(reported).toEqual([0, 1]);
  } finally {
    ending.abort();
  }
});

test.each([false, true])(
  "a Hub before the room by stage still gets the total room (with provider routes: %s)",
  async (withProviders) => {
    using scratch = enrollmentScratch();
    const tried: object[] = [];
    await using hub = await openHub(scratch, "old-stage-room", {
      status: (handle) => (input) => {
        if (!isHostStatusRequest(input.message))
          throw new Error("invalid sample");
        const { payload } = input.message;
        tried.push(payload);
        if ("stageSlots" in payload || "runnerProviderRoutes" in payload)
          throw new RequestRefusal("invalid-request");
        return handle(input);
      },
    });
    const host = openHost(scratch, hub);
    await host.join();
    const client = hostHub(host.state, scratch.clock);
    await client.status({
      hostSampleSeq: 1,
      sampledAtMs: scratch.clock.now(),
      availableSlots: 1,
      activeAttempts: 0,
      degraded: false,
      usableSlots: 1,
      limitedBy: "accounts",
      stageSlots: { pickup: 1, repair: 1, followup: 0, review: 0 },
      accountBudgets: [],
      ...(withProviders
        ? {
            runnerProviderRoutes: [
              {
                repo: "sample/widgets",
                pickup: ["openai"],
                repair: ["openai"],
                review: [],
                followup: [],
              },
            ],
          }
        : {}),
    });
    expect(tried).toHaveLength(withProviders ? 3 : 2);
    if (withProviders) expect(tried[0]).toHaveProperty("runnerProviderRoutes");
    expect(tried.at(-1)).not.toHaveProperty("runnerProviderRoutes");
    expect(tried.at(-1)).not.toHaveProperty("stageSlots");
    expect(tried.at(-1)).toMatchObject({
      usableSlots: 1,
      limitedBy: "accounts",
    });
    expect(client.acceptsExecutionPlace()).toBe(true);
  },
);

test("a Hub before runner settings revisions still receives provider routes and room by stage", async () => {
  using scratch = enrollmentScratch();
  const tried: object[] = [];
  await using hub = await openHub(scratch, "old-settings-rev", {
    status: (handle) => (input) => {
      if (!isHostStatusRequest(input.message))
        throw new Error("invalid sample");
      const { payload } = input.message;
      tried.push(payload);
      if ("runnerSettingsRevision" in payload)
        throw new RequestRefusal("invalid-request");
      return handle(input);
    },
  });
  const host = openHost(scratch, hub);
  await host.join();
  const client = hostHub(host.state, scratch.clock);
  await client.status({
    hostSampleSeq: 1,
    sampledAtMs: scratch.clock.now(),
    availableSlots: 1,
    activeAttempts: 0,
    degraded: false,
    usableSlots: 1,
    stageSlots: { pickup: 1, repair: 0, followup: 0, review: 0 },
    runnerSettingsRevision: 2,
    runnerProviderRoutes: [
      {
        repo: "sample/widgets",
        pickup: ["openai"],
        repair: [],
        review: [],
        followup: [],
      },
    ],
  });
  expect(tried).toHaveLength(2);
  expect(tried[0]).toHaveProperty("runnerSettingsRevision", 2);
  expect(tried[1]).not.toHaveProperty("runnerSettingsRevision");
  expect(tried[1]).toHaveProperty("runnerProviderRoutes");
  expect(tried[1]).toHaveProperty("stageSlots");
  expect(client.acceptsExecutionPlace()).toBe(true);
});

test.each(["refused", "held already"])(
  "an older Hub gets the proposal without the run's details (%s)",
  async (state) => {
    const sent: Record<string, unknown>[] = [];
    const report = hubResults(
      {
        signed: async (
          _path: string,
          { payload }: { payload: Record<string, unknown> },
        ) => {
          sent.push(payload);
          if ("executionMeta" in payload)
            throw new HubRefusal("invalid-request", "");
          if (state !== "refused") throw new HubRefusal("key-reused", "");
        },
      } as unknown as HubClient,
      () => ({}) as HostSigner,
    );
    const payload = {
      idempotencyKey: "proposal:one",
      summary: "Done",
    } as Parameters<typeof report>[0];
    await report({
      ...payload,
      executionMeta: {
        place: "process",
        procedure: "do-item",
        model: "example-model",
        exitCode: 0,
        durationMs: 42,
      },
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(payload);
  },
);
