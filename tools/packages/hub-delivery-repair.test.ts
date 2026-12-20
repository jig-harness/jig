// Scope: burst delivery intake and GitHub delivery-log repair across saturated
// lanes, bounded passes, restarts, multi-hour stops, and paused/fenced Hubs.
import { describe, expect, test } from "bun:test";
import { createGithubDeliveryLog } from "../../packages/hub/src/adapters/sources/delivery-log.ts";
import type { Fetch } from "../../packages/hub/src/adapters/sources/http.ts";
import {
  createHarness,
  TRACKER,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createDeliveryRepair,
  type IntakeDefect,
} from "../../packages/hub/src/intake/index.ts";
import {
  githubDelivery,
  openIntake,
  openIntakeStorage,
  REPO_ID,
  replied,
  reviewEvent,
  written,
} from "./hub-intake-fixture.ts";

const isoAt = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms).toString();
const parseIso = (text: string) =>
  Temporal.Instant.from(text).epochMilliseconds;

interface LoggedDelivery {
  id: number;
  guid: string;
  delivered_at: string;
  redelivery: boolean;
  status: string;
  status_code: number | null;
  repository_id?: number;
  payload?: ReturnType<typeof githubDelivery>;
}

/** Fake GitHub App delivery-log API with cursor pagination and redelivery callback. */
function createFakeGithubLog(
  options: {
    pageSize?: number;
    onRedeliver?: (entry: LoggedDelivery) => Promise<number>;
    nowMs?: () => number;
    token?: string;
  } = {},
) {
  const {
    pageSize = 100,
    onRedeliver,
    nowMs = () => Temporal.Now.instant().epochMilliseconds,
    token = "app-jwt-token",
  } = options;
  const entries: LoggedDelivery[] = [];
  const requestedRedeliveries: number[] = [];
  let listCalls = 0;
  let nextId = 1;
  let down = false;
  let forceLink: string | undefined;

  function append(
    partial: Omit<LoggedDelivery, "id"> & { id?: number },
  ): LoggedDelivery {
    const id = partial.id ?? nextId;
    nextId = Math.max(nextId, id + 1);
    const entry: LoggedDelivery = { ...partial, id };
    entries.push(entry);
    return entry;
  }

  const fetch: Fetch = async (url, init) => {
    const parsed = new URL(url);
    const auth = new Headers(init.headers).get("authorization");
    if (auth !== `Bearer ${token}`) {
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    if (down) return new Response("unavailable", { status: 503 });

    if (
      (init.method ?? "GET") === "GET" &&
      parsed.pathname === "/app/hook/deliveries"
    ) {
      listCalls += 1;
      const perPage = Math.min(
        pageSize,
        Number(parsed.searchParams.get("per_page") ?? pageSize),
      );
      const cursor = Number(parsed.searchParams.get("cursor") ?? 0);
      // GitHub returns deliveries newest-first.
      const newestFirst = [...entries].sort((a, b) => b.id - a.id);
      const slice = newestFirst.slice(cursor, cursor + perPage);
      const nextCursor = cursor + slice.length;
      const headers: Record<string, string> = {};
      if (forceLink !== undefined) {
        headers.link = forceLink;
      } else if (nextCursor < newestFirst.length) {
        headers.link = `<https://api.github.com/app/hook/deliveries?per_page=${perPage}&cursor=${nextCursor}>; rel="next"`;
      }
      return Response.json(
        slice.map(({ payload: _p, ...wire }) => wire),
        { status: 200, headers },
      );
    }

    const match = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(
      parsed.pathname,
    );
    if (init.method === "POST" && match) {
      const id = Number(match[1]);
      const original = entries.find((entry) => entry.id === id);
      if (!original)
        return Response.json({ message: "Not Found" }, { status: 404 });
      requestedRedeliveries.push(id);
      if (onRedeliver) {
        const status = await onRedeliver(original);
        append({
          guid: original.guid,
          delivered_at: isoAt(nowMs()),
          redelivery: true,
          status: status >= 200 && status < 300 ? "OK" : `HTTP ${status}`,
          status_code: status,
          ...(original.repository_id === undefined
            ? {}
            : { repository_id: original.repository_id }),
          ...(original.payload === undefined
            ? {}
            : { payload: original.payload }),
        });
      }
      return new Response(null, { status: 202 });
    }

    return Response.json({ message: "Not Found" }, { status: 404 });
  };

  return {
    entries,
    requestedRedeliveries,
    listCalls: () => listCalls,
    setDown: (value: boolean) => {
      down = value;
    },
    setForceLink: (link: string | undefined) => {
      forceLink = link;
    },
    append,
    fetch,
  };
}

function buildDeliveryLogClient(
  fakeFetch: Fetch,
  options: { capacity?: number; token?: string } = {},
) {
  const governed = createHarness({ capacity: options.capacity ?? 200 });
  let requests = 0;
  const log = createGithubDeliveryLog({
    fetch: fakeFetch,
    clock: {
      ...governed.clock,
      sleep: () => Promise.resolve("elapsed" as const),
    },
    budget: governed.budget,
    requestId: () => {
      requests += 1;
      return `repair-req-${requests}`;
    },
    governed,
    key: TRACKER,
    token: () => options.token ?? "app-jwt-token",
  });
  return { governed, log };
}

describe("burst delivery handling and recovery (AC 1)", () => {
  test("50 signed GitHub deliveries sent at once succeed on the default webhook lane", async () => {
    await using hub = await openIntake();
    const replies = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        hub
          .send(
            "github",
            githubDelivery(reviewEvent(10_000 + index), {
              deliveryId: `burst-${index}`,
            }),
          )
          .then(replied),
      ),
    );
    expect(replies.every((reply) => reply.status === 202)).toBe(true);
    expect(written(hub.db).deliveries).toHaveLength(50);
    expect(hub.webhookRefusals().total).toBe(0);
  });

  test("50 signed GitHub deliveries bursting a saturated lane are logged and all brought back by repair", async () => {
    await using hub = await openIntake({ lanes: { webhooks: 4 } });
    const baseMs = parseIso("2026-12-20T09:00:00Z");
    const fake = createFakeGithubLog({
      nowMs: () => baseMs + 5_000,
      onRedeliver: async (entry) => {
        if (!entry.payload) return 500;
        const reply = await hub.send("github", entry.payload);
        return reply.status;
      },
    });

    // Send 50 signed deliveries at once against a 4-slot lane: most get 503 hub-busy.
    const deliveries = Array.from({ length: 50 }, (_, index) =>
      githubDelivery(reviewEvent(20_000 + index), {
        deliveryId: `sat-${index}`,
      }),
    );
    const replies = await Promise.all(
      deliveries.map(async (payload, index) => {
        const res = replied(await hub.send("github", payload));
        fake.append({
          guid: `sat-${index}`,
          delivered_at: isoAt(baseMs + index * 10),
          redelivery: false,
          status: res.status === 202 ? "OK" : "hub-busy",
          status_code: res.status,
          repository_id: REPO_ID,
          payload,
        });
        return res;
      }),
    );

    const refusedCount = replies.filter((r) => r.status === 503).length;
    expect(refusedCount).toBeGreaterThan(0);
    expect(hub.webhookRefusals().total).toBe(refusedCount);
    expect(hub.webhookRefusals().byCode["hub-busy"]).toBe(refusedCount);
    expect(hub.webhookRefusalsLog).toHaveLength(refusedCount);
    expect(written(hub.db).deliveries.length).toBe(50 - refusedCount);

    // Repair reads the delivery log, asks GitHub to redeliver only the failed ones,
    // and every delivery ends up stored.
    const { log } = buildDeliveryLogClient(fake.fetch);
    const repair = createDeliveryRepair({
      forgeId: "github.com",
      log,
      storage: hub.storage,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => baseMs + 5_000,
    });
    const outcome = await repair.repairOnce();
    expect(outcome).toEqual({
      kind: "complete",
      scanned: 50,
      redelivered: refusedCount,
      remaining: false,
    });
    expect(fake.requestedRedeliveries).toHaveLength(refusedCount);
    expect(written(hub.db).deliveries).toHaveLength(50);
  });
});

describe("GitHub delivery-log repair (AC 2)", () => {
  test("redelivers only transient failures for configured repos and skips successes, permanent 4xx, and already-succeeded guids", async () => {
    using opened = openIntakeStorage();
    const t0 = parseIso("2026-12-20T09:00:00Z");
    const fake = createFakeGithubLog();

    fake.append({
      guid: "g-ok",
      delivered_at: isoAt(t0 + 1_000),
      redelivery: false,
      status: "OK",
      status_code: 202,
      repository_id: REPO_ID,
    });
    const fail503 = fake.append({
      guid: "g-503",
      delivered_at: isoAt(t0 + 2_000),
      redelivery: false,
      status: "hub-busy",
      status_code: 503,
      repository_id: REPO_ID,
    });
    const fail0 = fake.append({
      guid: "g-0",
      delivered_at: isoAt(t0 + 3_000),
      redelivery: false,
      status: "connection refused",
      status_code: 0,
      repository_id: REPO_ID,
    });
    fake.append({
      guid: "g-401",
      delivered_at: isoAt(t0 + 4_000),
      redelivery: false,
      status: "unauthorized",
      status_code: 401,
      repository_id: REPO_ID,
    });
    fake.append({
      guid: "g-400",
      delivered_at: isoAt(t0 + 5_000),
      redelivery: false,
      status: "invalid-request",
      status_code: 400,
      repository_id: REPO_ID,
    });
    fake.append({
      guid: "g-413",
      delivered_at: isoAt(t0 + 6_000),
      redelivery: false,
      status: "payload-too-large",
      status_code: 413,
      repository_id: REPO_ID,
    });
    fake.append({
      guid: "g-foreign",
      delivered_at: isoAt(t0 + 7_000),
      redelivery: false,
      status: "hub-busy",
      status_code: 503,
      repository_id: 9_999,
    });
    fake.append({
      guid: "g-already-ok",
      delivered_at: isoAt(t0 + 8_000),
      redelivery: false,
      status: "hub-busy",
      status_code: 503,
      repository_id: REPO_ID,
    });
    fake.append({
      guid: "g-already-ok",
      delivered_at: isoAt(t0 + 9_000),
      redelivery: true,
      status: "OK",
      status_code: 202,
      repository_id: REPO_ID,
    });
    const fail504 = fake.append({
      guid: "g-504",
      delivered_at: isoAt(t0 + 10_000),
      redelivery: false,
      status: "deadline-passed",
      status_code: 504,
      repository_id: REPO_ID,
    });
    const fail429 = fake.append({
      guid: "g-429",
      delivered_at: isoAt(t0 + 11_000),
      redelivery: false,
      status: "rate-limited",
      status_code: 429,
      repository_id: REPO_ID,
    });

    const { log } = buildDeliveryLogClient(fake.fetch);
    const repair = createDeliveryRepair({
      forgeId: "github.com",
      log,
      storage: opened.storage,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => t0 + 20_000,
    });
    const outcome = await repair.repairOnce();
    expect(outcome).toEqual({
      kind: "complete",
      scanned: 11,
      redelivered: 4,
      remaining: false,
    });
    expect(fake.requestedRedeliveries).toEqual([
      fail503.id,
      fail0.id,
      fail504.id,
      fail429.id,
    ]);
    expect(opened.storage.deliveryRepairPosition("github.com")).toEqual({
      forgeId: "github.com",
      lastGoodId: fail429.id,
      lastGoodAtMs: t0 + 11_000,
    });
  });

  test("enforces call bounds per pass, respects ADR-0021 budget, and resumes at its stored position across a restart", async () => {
    using opened = openIntakeStorage();
    const t0 = parseIso("2026-12-20T09:00:00Z");
    const fake = createFakeGithubLog({ pageSize: 4 });
    for (let i = 1; i <= 7; i += 1) {
      fake.append({
        guid: `bounded-${i}`,
        delivered_at: isoAt(t0 + i * 1_000),
        redelivery: false,
        status: "hub-busy",
        status_code: 503,
        repository_id: REPO_ID,
      });
    }

    const first = buildDeliveryLogClient(fake.fetch);
    const repair1 = createDeliveryRepair({
      forgeId: "github.com",
      log: first.log,
      storage: opened.storage,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => t0 + 10_000,
      maxRedeliveries: 3,
    });
    expect(await repair1.repairOnce()).toEqual({
      kind: "partial",
      scanned: 7,
      redelivered: 3,
      remaining: true,
    });
    expect(fake.requestedRedeliveries).toEqual([1, 2, 3]);
    expect(
      opened.storage.deliveryRepairPosition("github.com")?.lastGoodId,
    ).toBe(3);

    using reopened = opened.reopen();
    expect(reopened.deliveryRepairPosition("github.com")?.lastGoodId).toBe(3);

    const second = buildDeliveryLogClient(fake.fetch);
    const repair2 = createDeliveryRepair({
      forgeId: "github.com",
      log: second.log,
      storage: reopened,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => t0 + 20_000,
      maxRedeliveries: 3,
    });
    expect(await repair2.repairOnce()).toEqual({
      kind: "partial",
      scanned: 4,
      redelivered: 3,
      remaining: true,
    });
    expect(fake.requestedRedeliveries).toEqual([1, 2, 3, 4, 5, 6]);
    expect(reopened.deliveryRepairPosition("github.com")?.lastGoodId).toBe(6);

    expect(await repair2.repairOnce()).toEqual({
      kind: "complete",
      scanned: 1,
      redelivered: 1,
      remaining: false,
    });
    expect(fake.requestedRedeliveries).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(reopened.deliveryRepairPosition("github.com")?.lastGoodId).toBe(7);

    expect(await repair2.repairOnce()).toEqual({
      kind: "complete",
      scanned: 0,
      redelivered: 0,
      remaining: false,
    });
  });

  test("stops cleanly when ADR-0021 budget is spent or Link header points elsewhere", async () => {
    using opened = openIntakeStorage();
    const t0 = parseIso("2026-12-20T09:00:00Z");
    const fake = createFakeGithubLog();
    for (let i = 1; i <= 4; i += 1) {
      fake.append({
        guid: `gov-${i}`,
        delivered_at: isoAt(t0 + i * 1_000),
        redelivery: false,
        status: "hub-busy",
        status_code: 503,
        repository_id: REPO_ID,
      });
    }
    const defects: IntakeDefect[] = [];
    const { log } = buildDeliveryLogClient(fake.fetch, { capacity: 2 });
    const repair = createDeliveryRepair({
      forgeId: "github.com",
      log,
      storage: opened.storage,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => t0 + 10_000,
      onDefect: (d) => defects.push(d),
    });
    const held = await repair.repairOnce();
    expect(held).toMatchObject({
      kind: "held",
      code: "budget-exhausted",
      redelivered: 1,
    });
    expect(
      opened.storage.deliveryRepairPosition("github.com")?.lastGoodId,
    ).toBe(1);
    expect(defects.at(-1)).toEqual({
      stage: "repair",
      partition: "work",
      cause: "budget-exhausted",
    });

    fake.setForceLink(
      '<https://evil.example/app/hook/deliveries?cursor=2>; rel="next"',
    );
    const second = buildDeliveryLogClient(fake.fetch, { capacity: 20 });
    const badLink = await createDeliveryRepair({
      forgeId: "github.com",
      log: second.log,
      storage: opened.storage,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => t0 + 20_000,
    }).repairOnce();
    expect(badLink).toMatchObject({ kind: "held", code: "invalid-reply" });
  });

  test("stops the Hub for four hours and recovers every delivery in the gap after restart", async () => {
    const startMs = parseIso("2026-12-20T08:00:00Z");
    const fourHoursMs = 4 * 3_600_000;
    let nowMs = startMs;

    using opened = openIntakeStorage();
    const fake = createFakeGithubLog({ pageSize: 10, nowMs: () => nowMs });
    const initialClient = buildDeliveryLogClient(fake.fetch);
    const initialRepair = createDeliveryRepair({
      forgeId: "github.com",
      log: initialClient.log,
      storage: opened.storage,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => nowMs,
    });
    expect(await initialRepair.repairOnce()).toEqual({
      kind: "complete",
      scanned: 0,
      redelivered: 0,
      remaining: false,
    });
    expect(opened.storage.deliveryRepairPosition("github.com")).toEqual({
      forgeId: "github.com",
      lastGoodId: null,
      lastGoodAtMs: startMs,
    });

    // Hub is stopped for 4 hours while 35 deliveries fail across all four hours.
    for (let i = 0; i < 35; i += 1) {
      const atMs = startMs + Math.floor(((i + 1) / 36) * fourHoursMs);
      const payload = githubDelivery(reviewEvent(30_000 + i), {
        deliveryId: `outage-${i}`,
      });
      fake.append({
        guid: `outage-${i}`,
        delivered_at: isoAt(atMs),
        redelivery: false,
        status: "connection refused",
        status_code: 0,
        repository_id: REPO_ID,
        payload,
      });
    }

    // Restart the Hub 4 hours later over the same persisted database.
    nowMs = startMs + fourHoursMs;
    await using restartedHub = await openIntake();
    using reopened = opened.reopen();
    const redeliveringFake = createFakeGithubLog({
      pageSize: 10,
      nowMs: () => nowMs,
      onRedeliver: async (entry) => {
        if (!entry.payload) return 500;
        const res = await restartedHub.send("github", entry.payload);
        return res.status;
      },
    });
    for (const entry of fake.entries) redeliveringFake.append(entry);

    const restartedClient = buildDeliveryLogClient(redeliveringFake.fetch);
    const restartedRepair = createDeliveryRepair({
      forgeId: "github.com",
      log: restartedClient.log,
      storage: reopened,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => nowMs,
      maxRedeliveries: 20,
    });

    const pass1 = await restartedRepair.repairOnce();
    expect(pass1).toEqual({
      kind: "partial",
      scanned: 35,
      redelivered: 20,
      remaining: true,
    });
    const pass2 = await restartedRepair.repairOnce();
    expect(pass2).toEqual({
      kind: "complete",
      scanned: 35,
      redelivered: 15,
      remaining: false,
    });
    expect(written(restartedHub.db).deliveries).toHaveLength(35);
    expect(reopened.deliveryRepairPosition("github.com")?.lastGoodId).toBe(55);
  });

  test("skips repair without outbound calls when the Hub is fenced or paused", async () => {
    using opened = openIntakeStorage();
    const fake = createFakeGithubLog();
    const { log } = buildDeliveryLogClient(fake.fetch);
    const repair = createDeliveryRepair({
      forgeId: "github.com",
      log,
      storage: { ...opened.storage, serving: () => false },
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => parseIso("2026-12-20T09:00:00Z"),
    });
    expect(await repair.repairOnce()).toEqual({
      kind: "skipped",
      reason: "not-serving",
    });
    expect(fake.listCalls()).toBe(0);
  });

  test("carries a backfill cursor across passes when a gap spans more than maxListPages and caps attempts per GUID", async () => {
    using opened = openIntakeStorage();
    const t0 = parseIso("2026-12-20T09:00:00Z");
    const fake = createFakeGithubLog({ pageSize: 2, nowMs: () => t0 + 30_000 });
    // 10 entries across 5 pages, with only the oldest (#1) failing and #2..#10 succeeding.
    fake.append({
      guid: "deep-fail",
      delivered_at: isoAt(t0 + 1_000),
      redelivery: false,
      status: "connection refused",
      status_code: 0,
      repository_id: REPO_ID,
    });
    for (let i = 2; i <= 10; i += 1) {
      fake.append({
        guid: `ok-${i}`,
        delivered_at: isoAt(t0 + i * 1_000),
        redelivery: false,
        status: "OK",
        status_code: 202,
        repository_id: REPO_ID,
      });
    }

    const { log } = buildDeliveryLogClient(fake.fetch);
    const repair = createDeliveryRepair({
      forgeId: "github.com",
      log,
      storage: opened.storage,
      repositoryIds: new Set([String(REPO_ID)]),
      nowMs: () => t0 + 20_000,
      maxListPages: 2,
      maxAttemptsPerGuid: 2,
    });

    // Pass 1 reads pages 1..2 (4 entries), carries cursor forward without livelock.
    expect(await repair.repairOnce()).toEqual({
      kind: "partial",
      scanned: 4,
      redelivered: 0,
      remaining: true,
    });
    // Pass 2 reads pages 3..4 (8 entries total).
    expect(await repair.repairOnce()).toEqual({
      kind: "partial",
      scanned: 8,
      redelivered: 0,
      remaining: true,
    });
    // Pass 3 reaches page 5 (#1), redelivers #1, and advances watermark to #10!
    expect(await repair.repairOnce()).toEqual({
      kind: "complete",
      scanned: 10,
      redelivered: 1,
      remaining: false,
    });
    expect(fake.requestedRedeliveries).toEqual([1]);
    expect(
      opened.storage.deliveryRepairPosition("github.com")?.lastGoodId,
    ).toBe(10);

    // If the same GUID keeps failing on subsequent redeliveries, cap attempts at 2.
    fake.append({
      guid: "deep-fail",
      delivered_at: isoAt(t0 + 31_000),
      redelivery: true,
      status: "hub-busy",
      status_code: 503,
      repository_id: REPO_ID,
    });
    expect(await repair.repairOnce()).toEqual({
      kind: "complete",
      scanned: 1,
      redelivered: 1,
      remaining: false,
    });
    fake.append({
      guid: "deep-fail",
      delivered_at: isoAt(t0 + 32_000),
      redelivery: true,
      status: "hub-busy",
      status_code: 503,
      repository_id: REPO_ID,
    });
    expect(await repair.repairOnce()).toEqual({
      kind: "complete",
      scanned: 1,
      redelivered: 0,
      remaining: false,
    });
  });
});
