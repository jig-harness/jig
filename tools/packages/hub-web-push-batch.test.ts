// Scope: Hub Web Push batching and subscription ordering: share pull-opening
// reads within a batch of changed pull requests, and deliver a transition that
// lands during a drain to a device subscribed before it at the later serial. A
// right that ends in the last wait before a send stops it.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { describe, expect, test } from "bun:test";
import { FEED_DECISIONS } from "../../packages/hub/src/storage/feed-changes.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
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
  sendWaits,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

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

  test.each([
    { scenario: "the first read", advancingReads: 1, backlog: 0 },
    { scenario: "the retry limit", advancingReads: 3, backlog: 0 },
    { scenario: "a truncated backlog", advancingReads: 0, backlog: 10_001 },
    { scenario: "a feed gap", advancingReads: 0, backlog: 0, gap: true },
  ])(
    "keeps subscription order when handling $scenario",
    async ({ advancingReads, backlog, gap = false }) => {
      using scratch = enrollmentScratch();
      const vapid = makeVapid(scratch.directory);
      const device = makeDevice();
      const sent: PushNotificationPayload[] = [];
      const lateEndpoint = "https://fcm.googleapis.com/alice/late";
      await using hub = await openWork(scratch, {
        push: {
          vapid,
          lookup: PUBLIC_DNS,
          coalesceMs: 60_000,
          sendRaw: async (req) => {
            if (req.pinned.url.href === lateEndpoint)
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
              endpoint: "https://fcm.googleapis.com/alice/early",
              keys: makeDevice().keys,
              eventKinds: ["pr-ready"],
            }),
          )
        ).status,
      ).toBe(200);
      const { store, flush } = pushOf(hub);
      const [early] = store.listSubscriptions();
      assert(early);
      await flush();

      const nowMs = scratch.clock.now();
      const position = hub.hub.feedPosition(nowMs);
      const headSha = "2".repeat(40);
      const workId = `pull:${FORGE}:1001:31`;
      const earlierWork = `pull:${FORGE}:1001:32`;
      if (gap) {
        await keepReadyPull(hub, nowMs, { prNumber: 31, headSha });
        using storeDb = new Database(pushStorePath(hub.config.databasePath));
        storeDb.run("UPDATE push_state SET last_serial=last_serial-?", [
          FEED_DECISIONS + 1,
        ]);
        const boundarySerial = hub.hub.feedPosition(nowMs).serial;
        expect(
          store.upsertSubscription({
            viewer: early.viewer,
            sessionHash: early.sessionHash,
            grantRevision: early.grantRevision,
            endpoint: lateEndpoint,
            p256dh: device.keys.p256dh,
            authSecret: device.keys.auth,
            eventKinds: ["pr-ready"],
            nowMs,
            currentSerial: boundarySerial,
          }).ok,
        ).toBe(true);
        await flush();
        const transition = storeDb.query<{ first_serial: number }, [string]>(
          "SELECT first_serial FROM push_transition WHERE dedup_key=?",
        );
        expect(
          transition.get(`pr-ready:${workId}:${headSha}`)?.first_serial,
        ).toBe(0);
        expect(store.lastSerial()).toBe(boundarySerial);
        expect(sent).toEqual([]);
        return;
      }
      const ref = sourceItemOf(workId);
      assert(ref);
      const storage = hub.hub;
      const original = {
        feedPosition: storage.feedPosition,
        changedWorkSince: storage.changedWorkSince,
        openedPullsIn: storage.openedPullsIn,
      };
      await keepReadyPull(hub, nowMs, { prNumber: 31, headSha });
      if (backlog) await keepReadyPull(hub, nowMs, { prNumber: 32, headSha });
      // These cases advance a synthetic feed, so exercise the fallback for
      // decisions made by a Hub that has no Push-specific transition history.
      storeWork(hub, (db) => {
        db.run("DELETE FROM stream_delta WHERE p='work' AND audience='push'");
      });
      const setDraft = (draft: 0 | 1) =>
        storeWork(hub, (db) => {
          db.run("UPDATE source_item SET draft=? WHERE p=? AND item=?", [
            draft,
            ref.partition,
            ref.item,
          ]);
        });
      if (advancingReads) setDraft(1);

      // Step the feed by hand so the subscription and the move out of draft
      // happen inside the synchronous opening lookup.
      const oldSerial = position.serial + 1;
      const transitionSerial = backlog
        ? position.serial + backlog
        : oldSerial + advancingReads;
      let serial = backlog ? transitionSerial : oldSerial;
      let remainingReads = advancingReads;
      const subscribe = (currentSerial: number) => {
        expect(
          store.upsertSubscription({
            viewer: early.viewer,
            sessionHash: early.sessionHash,
            grantRevision: early.grantRevision,
            endpoint: lateEndpoint,
            p256dh: device.keys.p256dh,
            authSecret: device.keys.auth,
            eventKinds: ["pr-ready"],
            nowMs,
            currentSerial,
          }).ok,
        ).toBe(true);
      };
      if (backlog) subscribe(transitionSerial - 1);
      Object.assign(storage, {
        feedPosition: () => ({ ...position, serial }),
        changedWorkSince: (after: number, limit: number) => {
          if (serial - after > FEED_DECISIONS) return undefined;
          const next = backlog ? Math.min(after + limit, serial) : serial;
          const work = new Map<string, number>();
          if (next > after) work.set(workId, next);
          if (backlog && after < oldSerial) work.set(earlierWork, oldSerial);
          return { serial: next, work, truncated: next < serial };
        },
        openedPullsIn: (...args: Parameters<typeof original.openedPullsIn>) => {
          if (remainingReads > 0) {
            remainingReads -= 1;
            if (remainingReads === 0) {
              subscribe(serial);
              setDraft(0);
            }
            serial += 1;
          }
          return original.openedPullsIn(...args);
        },
      });
      try {
        await flush();
      } finally {
        Object.assign(storage, original);
      }

      using storeDb = new Database(pushStorePath(hub.config.databasePath), {
        readonly: true,
        safeIntegers: true,
      });
      const transition = storeDb.query<{ first_serial: bigint }, [string]>(
        "SELECT first_serial FROM push_transition WHERE dedup_key=?",
      );
      expect(
        transition.get(`pr-ready:${workId}:${headSha}`)?.first_serial,
      ).toBe(BigInt(transitionSerial));
      if (backlog) {
        expect(
          transition.get(`pr-ready:${earlierWork}:${headSha}`)?.first_serial,
        ).toBe(BigInt(position.serial + 1));
      }
      expect(sent.map(({ kind }) => kind)).toEqual(["pr-ready"]);
    },
  );
});

test("a right that ends in a wait before the send stops an ordinary notice too", async () => {
  using scratch = enrollmentScratch();
  const { found, passWith } = sendWaits();
  let sent = 0;
  await using hub = await openWork(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: async () => {
        found();
        return await PUBLIC_DNS();
      },
      coalesceMs: 3_600_000,
      sendRaw: async () => {
        sent += 1;
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  const both = [WIDGETS.repoId, SECRETS.repoId];
  await hub.admin.allowViewer({ ...terms, repositories: both });
  const chosen = await ask(
    hub,
    "feed",
    "/feed/push/subscribe",
    await browser(hub, asAlice),
    frame("push.subscribe", {
      endpoint: "https://fcm.googleapis.com/alice/phone",
      keys: makeDevice().keys,
      eventKinds: ["pr-ready"],
    }),
  );
  expect(chosen.status).toBe(200);
  /** A pull gets ready, and the right to its repository ends in this wait. */
  const readyWhile = async (number: number) => {
    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 20 + number,
      headSha: String(number).repeat(40),
      repository: SECRETS,
    });
    const waits = await passWith(hub, number, () =>
      hub.admin.allowViewer({ ...terms, repositories: [WIDGETS.repoId] }),
    );
    await hub.admin.allowViewer({ ...terms, repositories: both });
    return waits;
  };
  const waits = await readyWhile(0);
  expect(sent).toBe(1);
  expect(waits).toBeGreaterThan(0);
  for (let number = 1; number <= waits; number += 1)
    expect(await readyWhile(number)).toBe(number);
  expect(sent).toBe(1);
});
