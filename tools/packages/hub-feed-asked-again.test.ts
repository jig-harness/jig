// Scope: the dispatcher's own loop against a Hub that stops while the disk still
// holds up the admission of its poll.
import { expect, spyOn, test } from "bun:test";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { disk } from "../../packages/hub/src/storage/disk-flush.ts";
import {
  makeLoopConfig,
  makeLoopHarness,
  writeLimitsHarness,
} from "./dispatcher-loop-fixture.ts";
import { ISSUE, openOffers, WORK_ID } from "./hub-offers-fixture.ts";

test("a poll that a stopping Hub refuses is asked again and gets its work", async () => {
  await using offers = await openOffers();
  const { hub, host, scratch, dispatch } = offers;
  await offers.join();

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  // Once let go, no flush waits for the real disk: a slow one would outlast the
  // grace of the stop, and the poll would be cut off instead of refused.
  using _slow = spyOn(disk, "flush").mockImplementation(async () => {
    reached.resolve();
    await release.promise;
  });

  const clock = {
    now: scratch.clock.now,
    sleep: (ms: number) => Bun.sleep(Math.min(ms, 20)),
  };
  const { directory } = scratch;
  const harness = writeLimitsHarness(directory, "harness", "exit 1");
  const { ports } = makeLoopHarness(
    makeLoopConfig(directory, hub.pin.instanceId, harness, []),
    clock,
  );
  const real = hostHub(host.state, clock);
  const refused = Promise.withResolvers<unknown>();
  const served = Promise.withResolvers<string>();
  const shutdown = new AbortController();
  const loop = runHost(
    {
      ...ports,
      hub: {
        ...ports.hub,
        feed: (cursor, signal) =>
          real.feed(cursor, signal).catch((error: unknown) => {
            refused.resolve(error);
            throw error;
          }),
        // This host has no runner, so it answers the offer it got with a no.
        async decline({ workId }) {
          served.resolve(workId);
          return true;
        },
      },
    },
    shutdown.signal,
  );
  try {
    await Promise.race([reached.promise, loop]);
    const { port } = new URL(hub.pin.hubUrl);
    const restarted = hub.restart(Number(port));
    // The Hub has begun to stop. Past its grace it would cut the connection.
    release.resolve();
    expect(await refused.promise).toMatchObject({ code: "recovery-paused" });
    await restarted;

    await dispatch(ISSUE, {}, hub.hub);
    expect(await Promise.race([served.promise, loop])).toBe(WORK_ID);
  } finally {
    release.resolve();
    shutdown.abort();
    await loop;
  }
}, 40_000);
