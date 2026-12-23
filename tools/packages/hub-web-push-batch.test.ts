// Scope: Hub Web Push batching and subscription ordering: share pull-opening
// reads within a batch of changed pull requests, and deliver a transition that
// lands during a drain to a device subscribed before it at the later serial.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { PushNotificationPayload } from "../../packages/protocol/src/web-push.ts";
import { pushStorePath } from "../../packages/hub/src/push/store.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import {
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import { FORGE, openWork } from "./hub-work-fixture.ts";

describe("Hub Web Push batching", () => {
  test("a batch of changed pull requests shares one pull-opening lookup per repository", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    const sent: PushNotificationPayload[] = [];
    const device = makeDevice();
    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        coalesceMs: 60_000,
        sendRaw: async (req) => {
          sent.push(decryptPush(req.body, device));
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    await hub.admin.allowViewer({ ...terms, fleetScope: "all" });
    const alice = await browser(hub, asAlice);
    expect(
      (
        await ask(
          hub,
          "feed",
          "/feed/push/subscribe",
          alice,
          frame("push.subscribe", {
            endpoint: "https://fcm.googleapis.com/alice/batch",
            keys: device.keys,
            eventKinds: ["pr-ready"],
          }),
        )
      ).status,
    ).toBe(200);
    await pushOf(hub).flush();

    const original = hub.hub.openedPullsIn;
    let reads = 0;
    (hub.hub as { openedPullsIn: typeof original }).openedPullsIn = (
      forge,
      repository,
    ) => {
      reads += 1;
      return original.call(hub.hub, forge, repository);
    };
    try {
      scratch.advance(1_000);
      for (const prNumber of [21, 22, 23])
        await keepReadyPull(hub, scratch.clock.now(), {
          prNumber,
          headSha: String(prNumber % 10).repeat(40),
        });
      await pushOf(hub).flush();
    } finally {
      (hub.hub as { openedPullsIn: typeof original }).openedPullsIn = original;
    }
    expect(reads).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe("pr-ready");
    expect(sent[0]?.title).toBe("3 pull requests ready to merge");
  });

  test("a device that subscribes before a transition during a drain receives it and records the later serial", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    const device = makeDevice();
    const sent: { endpoint: string; payload: PushNotificationPayload }[] = [];
    let enteredSend: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enteredSend = resolve;
    });
    let releaseSend: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let blocked = false;
    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        coalesceMs: 60_000,
        sendRaw: async (req) => {
          sent.push({
            endpoint: req.pinned.url.href,
            payload: decryptPush(req.body, device),
          });
          if (!blocked) {
            blocked = true;
            enteredSend?.();
            await gate;
          }
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    await hub.admin.allowViewer({ ...terms, fleetScope: "all" });
    const alice = await browser(hub, asAlice);
    const earlyEndpoint = "https://fcm.googleapis.com/alice/early";
    const lateEndpoint = "https://fcm.googleapis.com/alice/late";
    expect(
      (
        await ask(
          hub,
          "feed",
          "/feed/push/subscribe",
          alice,
          frame("push.subscribe", {
            endpoint: earlyEndpoint,
            keys: device.keys,
            eventKinds: ["pr-ready"],
          }),
        )
      ).status,
    ).toBe(200);
    await pushOf(hub).flush();

    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 31,
      headSha: "1".repeat(40),
    });
    const flushing = pushOf(hub).flush();
    await entered;

    expect(
      (
        await ask(
          hub,
          "feed",
          "/feed/push/subscribe",
          alice,
          frame("push.subscribe", {
            endpoint: lateEndpoint,
            keys: device.keys,
            eventKinds: ["pr-ready"],
          }),
        )
      ).status,
    ).toBe(200);
    const late = pushOf(hub)
      .store.listSubscriptions()
      .find((sub) => sub.endpoint === lateEndpoint);
    expect(late).toBeDefined();
    scratch.advance(1_000);
    const headSha = "2".repeat(40);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 31,
      headSha,
    });
    releaseSend?.();
    await flushing;

    const lateSent = sent.filter(({ endpoint }) => endpoint === lateEndpoint);
    expect(lateSent).toHaveLength(1);
    expect(lateSent[0]?.payload.kind).toBe("pr-ready");
    using storeDb = new Database(pushStorePath(hub.config.databasePath), {
      readonly: true,
      safeIntegers: true,
    });
    const transition = storeDb
      .query<{ first_serial: bigint }, [string]>(
        "SELECT first_serial FROM push_transition WHERE dedup_key=?",
      )
      .get(`pr-ready:pull:${FORGE}:1001:31:${headSha}`);
    expect(transition).not.toBeNull();
    expect(Number(transition?.first_serial)).toBeGreaterThan(
      late?.subscribedSerial ?? Number.MAX_SAFE_INTEGER,
    );
  });
});
