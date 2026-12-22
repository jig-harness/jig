// Scope: what the host tells the Hub of its slots and when it says so again,
// and the form its results take for a Hub that is older than the host.
import { describe, expect, test } from "bun:test";
import type { HostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import type { HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { statusReport } from "../../packages/dispatcher/src/host/status.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import type {
  HostClock,
  HostSigner,
  HubClient,
} from "../../packages/protocol/src/hub-client.ts";
import { eventually } from "./dispatcher-host-fixture.ts";

describe("what the host says of its slots", () => {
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
