// Scope: the delivery repair against a GitHub log no test Hub controls: entries
// out of order, without a readable form, or with an ID above 2^53, and full
// reads of the repository that have to stay rare.
import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { enableLoopStalls } from "../../packages/hub/src/adapters/loop-stalls.ts";
import { createDeliveryLog } from "../../packages/hub/src/adapters/sources/delivery-log.ts";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { startDeliveryRepair } from "../../packages/hub/src/intake/delivery-repair.ts";
import { governance, KEYS } from "../../packages/hub/src/program/sources.ts";
import type { SourcesConfig } from "../../packages/hub/src/program/sources-config.ts";
import { until } from "./hub-sources-fixture.ts";

const MINUTE_MS = 60_000;
/** The entries the stand-in puts on one page. */
const PAGE = 3;
const SOURCES: SourcesConfig = {
  registries: [],
  checkpointKeys: [],
  registryTokenFile: "",
};

interface Entry {
  readonly id: string;
  readonly minutesAgo: number;
  readonly status?: number;
  readonly guid?: string;
}

/** Run the repair over a fixed log. Its waits end at once, but time stands
 * still until `pass` moves it. */
function repairOver(
  entries: () => readonly Entry[],
  readAttempt = () => undefined,
) {
  const system = createSystemClock();
  const startedAtMs = system.wallMs();
  let elapsedMs = 0;
  let due = Promise.withResolvers<void>();
  const clock = {
    ...system,
    wallMs: () => startedAtMs + elapsedMs,
    monotonicMs: () => elapsedMs,
    async sleep(ms: number, signal?: AbortSignal) {
      // Only the loop waits this long; every other wait is a deadline.
      if (ms < 30_000) return await system.sleep(ms === 250 ? 0 : ms, signal);
      passes += 1;
      const stopped = Promise.withResolvers<void>();
      signal?.addEventListener("abort", () => stopped.resolve());
      if (!signal?.aborted) await Promise.race([due.promise, stopped.promise]);
      return signal?.aborted ? "aborted" : "elapsed";
    },
  } as const;
  let passes = 0;
  let through = startedAtMs - 60 * MINUTE_MS;
  let scans = 0;
  const retried: string[] = [];
  const faults: string[] = [];
  const governed = governance({ config: SOURCES, clock });
  const log = createDeliveryLog({
    clock,
    governed,
    budget: governed.budget,
    store: governed.store,
    key: KEYS.deliveries,
    requestId: () => crypto.randomUUID(),
    token: () => "app-token",
    async fetch(url, init) {
      if (init.method === "POST") {
        retried.push(new URL(url).pathname.split("/").at(-2) ?? "");
        return new Response(null, { status: 202 });
      }
      const all = entries();
      const from = Number(new URL(url).searchParams.get("cursor") ?? 0);
      const rows = all.slice(from, from + PAGE).map(
        ({ id, minutesAgo, status = 200, guid = `guid-${id}` }) =>
          `{"id":${id},"guid":"${guid}","repository_id":1001,"redelivery":false,
            "status_code":${status},"delivered_at":"${Temporal.Instant.fromEpochMilliseconds(startedAtMs - minutesAgo * MINUTE_MS)}"}`,
      );
      const next = `<https://api.github.com/app/hook/deliveries?cursor=${from + PAGE}>; rel="next"`;
      return new Response(`[${rows.join(",")}]`, {
        headers: from + PAGE < all.length ? { link: next } : {},
      });
    },
  });
  const repair = startDeliveryRepair({
    clock,
    log,
    repositoryId: "1001",
    ready: async () => true,
    serving: () => true,
    through: () => through,
    async advance(at) {
      through = at;
      return { ok: true };
    },
    lastAttempt: () => {
      readAttempt();
      return { count: 0, sentAt: 0 };
    },
    reserveAttempt: async () => true,
    async scanRepository() {
      scans += 1;
      return true;
    },
    onDefect: ({ cause }) => faults.push(cause),
  });
  return {
    retried,
    faults,
    scans: () => scans,
    behindMs: () => clock.wallMs() - through,
    async pass(minutes = 0) {
      const before = passes;
      elapsedMs += minutes * MINUTE_MS;
      const last = due;
      due = Promise.withResolvers<void>();
      last.resolve();
      await until("the next pass", () => passes > before);
    },
    settled: () => until("the first pass", () => passes > 0),
    [Symbol.asyncDispose]: () => repair[Symbol.asyncDispose](),
  };
}

test("a delivery is sent again though older entries are out of order", async () => {
  await using repair = repairOver(() => [
    { id: "3", minutesAgo: 10, status: 503 },
    { id: "5", minutesAgo: 90 },
    { id: "4", minutesAgo: 11, status: 503 },
    { id: "2", minutesAgo: 20.1 },
    { id: "1", minutesAgo: 20, status: 503 },
  ]);
  await repair.settled();
  expect(repair.retried).toEqual(["1", "4", "3"]);
  expect(repair.faults).toEqual([]);
});

test("a delivery ID above 2^53 is asked for digit by digit", async () => {
  await using repair = repairOver(() => [
    { id: "1234567890123456789", minutesAgo: 10, status: 503 },
  ]);
  await repair.settled();
  expect(repair.retried).toEqual(["1234567890123456789"]);
});

test("an unreadable entry costs one full read and holds nothing up", async () => {
  let entries: Entry[] = [
    { id: "2", minutesAgo: 10, status: 503 },
    { id: "1", minutesAgo: 20, guid: "" },
  ];
  await using repair = repairOver(() => entries);
  await repair.settled();
  expect(repair.retried).toEqual(["2"]);
  entries = [{ id: "3", minutesAgo: 9, guid: "guid-2" }, ...entries];
  await repair.pass();
  expect(repair.behindMs()).toBeLessThan(MINUTE_MS);
  // The entry stays on the first page, behind what is settled.
  await repair.pass(61);
  expect(repair.scans()).toBe(1);
});

test("deliveries that stay refused cause one full read an hour", async () => {
  const refused: Entry[] = [{ id: "1", minutesAgo: 5, status: 400 }];
  await using repair = repairOver(() => refused);
  await repair.settled();
  expect(repair.scans()).toBe(1);
  refused.unshift({ id: "2", minutesAgo: -5, status: 400 });
  await repair.pass(10);
  expect(repair.scans()).toBe(1);
  await repair.pass(51);
  expect(repair.scans()).toBe(2);
  await repair.pass();
  expect(repair.scans()).toBe(2);
  expect(repair.behindMs()).toBeLessThan(MINUTE_MS);
});

test("delivery repair measures synchronous retry selection after the log answers", async () => {
  let time = 0;
  using monitor = enableLoopStalls({ emit: () => undefined, now: () => time });
  await using repair = repairOver(
    () => [{ id: "1", minutesAgo: 20, status: 503 }],
    () => {
      time += 125;
    },
  );
  await repair.settled();
  await setImmediate();
  expect(monitor.worst()).toMatchObject({
    name: "source-delivery-repair",
    milliseconds: 125,
  });
  expect(repair.retried).toEqual(["1"]);
});
