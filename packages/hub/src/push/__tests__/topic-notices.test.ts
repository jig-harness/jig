// Scope: what decides over a device of somebody who has only topics when the
// Hub can't tell, and which questions are news, without a Hub.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PUSH_READY_COUNT } from "@jig/protocol/web-push";
import type { LiveViewerGrant } from "../../core/viewer/ports.ts";
import type { AskTimes } from "../../storage/topic-asks.ts";
import { buildPushPayload } from "../events.ts";
import { PushStore } from "../store.ts";
import {
  inTopics,
  keepsDevice,
  questionNews,
  reportNews,
  stillNews,
  topicBatches,
} from "../topic-notices.ts";

const reads = (repositories: readonly string[]) =>
  ({
    capabilities: ["work.read"],
    repositories,
  }) as unknown as LiveViewerGrant;
const member = { belongsToTopic: () => true };
const nobody = { belongsToTopic: () => false };

test("a device is removed only when it is known that its person is in no topic", async () => {
  expect(keepsDevice(reads(["1"]), nobody, undefined)).toBe(true);
  expect(keepsDevice(reads([]), member, "p1")).toBe(true);
  expect(keepsDevice(reads([]), nobody, "p1")).toBe(false);
  expect(keepsDevice(reads([]), member, null)).toBe(false);
  expect(keepsDevice(reads([]), member, undefined)).toBeUndefined();

  const person = (found: unknown, storage = member) =>
    inTopics(
      { ...storage, findTopicPerson: async () => found } as never,
      "front:alice",
    );
  expect(await person({ ok: true, value: "p1" })).toBe("p1");
  expect(await person({ ok: true, value: "p1" }, nobody)).toBeNull();
  expect(await person({ ok: true, value: undefined })).toBeNull();
  expect(await person({ ok: false, error: "unavailable" })).toBeUndefined();
});

test("news is a call since then, or a time that ran out since then", () => {
  const ask = (
    askId: string,
    batchId: string,
    askedAtMs: number,
    dueAtMs: number | null = null,
  ): AskTimes => ({ askId, batchId, askedAtMs, dueAtMs });
  const news = questionNews(
    [
      ask("before", "b1", 50),
      ask("late", "b1", 50, 150),
      ask("late-before", "b1", 50, 90),
      ask("new", "b2", 120),
      ask("new-too", "b2", 120, 400),
      ask("late-when-asked", "b3", 130, 125),
    ],
    100,
    200,
  );
  expect(news.map(({ dedupKey, questions }) => [dedupKey, questions])).toEqual([
    ["topic-asked:b2", { count: 2, late: false }],
    ["topic-asked:b3", { count: 1, late: false }],
    ["topic-due:late", { count: 1, late: true }],
  ]);
  expect(topicBatches(news).map((batch) => batch.length)).toEqual([2, 1]);
  expect(stillNews(news, news)).toBe(true);
  expect(stillNews(news, news.slice(1))).toBe(false);
  const fewer = questionNews([ask("new", "b2", 120)], 100, 200);
  expect(stillNews(fewer, news)).toBe(false);
});

test("a notice names no higher number than a device takes", () => {
  const length = MAX_PUSH_READY_COUNT + 1;
  const asks = Array.from({ length }, (_, at) => ({
    askId: `ask-${at}`,
    batchId: `call-${at % 2}`,
    askedAtMs: 100,
    dueAtMs: null,
  }));
  const [batch = []] = topicBatches(questionNews(asks, 100, 200));
  const payload = buildPushPayload("inst-1", batch);
  expect(payload?.questions?.count).toBe(MAX_PUSH_READY_COUNT);
});

test("a receipt stays as long as its question is news, however many others come", () => {
  const directory = mkdtempSync(join(tmpdir(), "jig-receipts-"));
  try {
    const path = join(directory, "hub.push");
    using store = new PushStore(path, "inst-1");
    const nowMs = 1_800_000_000_000;
    const key = "topic-asked:first";
    const device = store.upsertSubscription({
      viewer: "front:alice",
      sessionHash: null,
      grantRevision: 1,
      endpoint: "https://push.example.com/phone",
      p256dh: "key",
      authSecret: "secret",
      eventKinds: ["topic-questions"],
      nowMs,
      currentSerial: 1,
      topicsBefore: [key],
    });
    if (!device.ok) throw new Error("no device");
    {
      using others = new Database(path);
      others.run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<50000)
         INSERT INTO push_delivered(instance_id,subscription_id,dedup_key,delivered_at_ms)
         SELECT 'inst-1',?,'pr-ready:'||i,? FROM n`,
        [device.subscriptionId, nowMs + 1],
      );
    }
    const untold = () => store.filterUndelivered(device.subscriptionId, [key]);
    const DAY = 24 * 3_600_000;
    store.pruneExpired(nowMs + DAY);
    expect(untold()).toEqual([]);
    store.pruneExpired(nowMs + DAY + 1);
    expect(untold()).toEqual([key]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("each reported answer is news by its own number, and one changed since stops the notice", () => {
  const news = reportNews([
    { askId: "a", answerNo: 1 },
    { askId: "b", answerNo: 1 },
  ]);
  expect(news.map(({ dedupKey, questions }) => [dedupKey, questions])).toEqual([
    ["topic-reported:a:1", { count: 1, late: false, reported: true }],
    ["topic-reported:b:1", { count: 1, late: false, reported: true }],
  ]);
  const asked = questionNews(
    [{ askId: "a", batchId: "b", askedAtMs: 120, dueAtMs: null }],
    100,
    200,
  );
  expect(
    topicBatches([...news, ...asked]).map((batch) => batch.length),
  ).toEqual([1, 2]);
  expect(stillNews(news, reportNews([{ askId: "a", answerNo: 1 }]))).toBe(
    false,
  );
});
