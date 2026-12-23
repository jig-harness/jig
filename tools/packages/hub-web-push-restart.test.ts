// Scope: Web Push receipt and retry persistence across Hub shutdown.
import { expect, test } from "bun:test";
import type { RawPushResponse } from "../../packages/hub/src/push/transport.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, browser, frame } from "./hub-viewer-requests.ts";
import {
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";

test.each([201, 500])(
  "settles push service status %i during shutdown before reopening the store",
  async (status) => {
    using scratch = enrollmentScratch();
    const device = makeDevice();
    const firstSend = Promise.withResolvers<void>();
    const firstReply = Promise.withResolvers<RawPushResponse>();
    const tags: string[] = [];
    await using hub = await openWork(scratch, {
      push: {
        vapid: makeVapid(scratch.directory),
        lookup: PUBLIC_DNS,
        coalesceMs: 60_000,
        sendRaw: async ({ body }) => {
          tags.push(decryptPush(body, device).tag);
          if (tags.length === 1) {
            firstSend.resolve();
            return firstReply.promise;
          }
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    const alice = await browser(hub, asAlice);
    const sub = await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/restart",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(sub.status).toBe(200);
    await pushOf(hub).flush();

    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 21,
      headSha: "2".repeat(40),
    });
    const flushed = pushOf(hub).flush();
    await Promise.race([firstSend.promise, flushed]);
    expect(tags).toHaveLength(1);
    // restart() calls delivery.stop() before its first suspension.
    const restarted = hub.restart();
    firstReply.resolve({ status, retryAfterHeader: null });
    await Promise.all([flushed, restarted]);

    await pushOf(hub).flush();
    expect(tags).toHaveLength(1);
    const [subscription] = pushOf(hub).store.listSubscriptions();
    expect(subscription?.failureCount).toBe(status === 500 ? 1 : 0);

    scratch.advance(60_000);
    await pushOf(hub).flush();
    expect(tags.slice(1)).toEqual(status === 500 ? tags.slice(0, 1) : []);
  },
);
