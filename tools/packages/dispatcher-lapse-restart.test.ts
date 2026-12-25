// Scope: a dispatcher that dies just after a lease lapsed during the evidence
// read. What it decided is on disk, so the next one leaves the lease to the Hub.
import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type {
  HostHub,
  Renewal,
} from "../../packages/dispatcher/src/host/hub.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { makeLoopHarness } from "./dispatcher-loop-fixture.ts";
import { openPullWorld, ROUND } from "./hub-hold-rounds-fixture.ts";

type Renew = HostHub["renew"];

/** A claimed round whose evidence read gets no answer. Once it is cancelled, it
 * ends when `readEnds` does. */
async function openWaitingRound(renew: Renew, readEnds?: Promise<void>) {
  const reading = Promise.withResolvers<void>();
  const world = await openPullWorld({
    tapHub: (hub) => ({
      ...hub,
      renew,
      async world(_workId, _threadsOnly, limits) {
        const cancelled = Promise.withResolvers<never>();
        limits?.signal?.addEventListener("abort", async () => {
          await readEnds;
          cancelled.reject(new Error("The read was cancelled"));
        });
        reading.resolve();
        return cancelled.promise;
      },
    }),
  });
  await world.readPull({ mergeable: "CONFLICTING" });
  expect(
    await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
  ).toMatchObject({ ok: true });
  const taken = await world.attempts.take(await world.nextOffer());
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected Taken, got ${JSON.stringify(taken)}`,
  );
  await reading.promise;
  return { world, taken };
}

test("a dispatcher killed while a lapsed attempt waits for a renewal leaves the lease to the Hub", async () => {
  const unanswered = Promise.withResolvers<Renewal>();
  const readEnds = Promise.withResolvers<void>();
  let renewals = 0;
  let renewAgain: (() => void) | undefined;
  const { world, taken } = await openWaitingRound(async (grant) => {
    renewals += 1;
    if (renewals > 1) return unanswered.promise;
    // The next renewal is on its way before this one's lease reaches its end.
    renewAgain?.();
    return {
      leaseId: grant.leaseId,
      status: "renewed",
      endsAtMs: world.scratch.clock.now(),
    };
  }, readEnds.promise);
  await using _world = world;
  renewAgain = taken.renewNow;
  try {
    const has = (name: string) =>
      world.events.some(({ event }) => event === name);
    const onDisk = () =>
      [...world.slots.held(), ...world.slots.cleanup()][0]?.read();
    taken.renewNow();
    await eventually("the lease reaches its cutoff", () => has("stopping"));
    // The cancelled read has not ended yet, and the decision is saved already.
    expect(has("not-started")).toBe(false);
    expect(onDisk()).toMatchObject({ phase: "cleanup", waitForLapse: true });
    readEnds.resolve();
    await eventually("the read ends", () => has("not-started"));
    // The second renewal is still unanswered, so the attempt is not over.
    expect(renewals).toBe(2);
    expect(has("left-to-lapse")).toBe(false);
    const saved = onDisk();
    expect(saved).toMatchObject({ phase: "cleanup", waitForLapse: true });
    assert(saved?.phase === "cleanup");
    assert(saved.offer.target.targetKind === "pr-branch");
    const { branch } = saved.offer.target;

    // The first dispatcher does nothing more. Another one starts on its state.
    const released: string[] = [];
    let isListed = false;
    let nowMs = world.scratch.clock.now();
    const next = makeLoopHarness(world.config, {
      now: () => nowMs,
      sleep: async () => undefined,
    });
    const directory = join(world.config.attempts, saved.grant.leaseId);
    expect(existsSync(directory)).toBe(true);
    const stop = new AbortController();
    const running = runHost(
      {
        ...next.ports,
        slots: world.slots,
        hub: {
          ...next.ports.hub,
          hostId: () => world.hostTerm().hostId,
          release: async (_grant, reason) => {
            released.push(reason);
            return nowMs;
          },
          gcCandidates: async (repo) => ({
            repo,
            serverTimeMs: nowMs,
            candidates: isListed
              ? [
                  {
                    workId: ROUND,
                    branch,
                    safeToPruneAfterAtMs: nowMs,
                  },
                ]
              : [],
          }),
        } as HostHub,
      },
      stop.signal,
    );
    try {
      await eventually("the first feed poll", () => next.polls() > 0);
      expect(released).toEqual([]);
      expect(existsSync(directory)).toBe(true);
      isListed = true;
      nowMs += 60_000;
      next.tickFeed();
      await eventually(
        "the workspace is collected",
        () => !existsSync(directory),
      );
      await eventually(
        "the cleanup is settled",
        () => world.slots.cleanup().length === 0,
      );
      expect(released).toEqual([]);
    } finally {
      stop.abort();
      await running;
    }
  } finally {
    readEnds.resolve();
    unanswered.resolve({ status: "lease-expired" } as Renewal);
    await taken.ended;
  }
  expect(world.slots.held()).toEqual([]);
  expect(world.slots.cleanup()).toEqual([]);
});

test.each(["stopped", "host-shutdown"] as const)(
  "an evidence read ended by %s is still released for that reason",
  async (reason) => {
    const { world, taken } = await openWaitingRound(
      async () => ({ status: "work-stopped", endsAtMs: 0 }) as Renewal,
    );
    await using _world = world;
    if (reason === "stopped") taken.renewNow();
    else world.stopHost();
    await taken.ended;
    expect(world.events.at(-1)).toMatchObject({
      event: "released",
      details: { reason },
    });
    expect(world.slots.cleanup()).toEqual([]);
  },
);
