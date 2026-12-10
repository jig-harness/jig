import { expect, test } from "bun:test";
import { FOLD_VERSION, PROJECTION_ROW_LIMITS } from "../../core/feed-fold.ts";
import { LATEST_LINE_KEY } from "../../core/host-wire.ts";
import { rebuildHostProjections } from "../../core/feed-operations.ts";
import { hostPartition } from "../../core/partitions.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const T0 = 1_800_000_000_000;
const PARTITION = hostPartition("busy-host");
const INCARNATION = "inc-1";
const context = {
  unit: "projection-bounds",
  signal: new AbortController().signal,
  deadlineAt: Number.MAX_SAFE_INTEGER,
};

const LAUNCHES = 20_000;
const PICKUPS = 5_000;
const NOISE = 5_000;

function open() {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  const insert = sqlite.client.prepare(
    "INSERT INTO hub_reports (partition, incarnation, repository, kind, key, generation, revision, body, reported_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)",
  );
  const seed = (
    repository: string,
    launches: number,
    pickups: number,
    noise: number,
  ) => {
    sqlite.client.transaction(() => {
      let revision = 0;
      const add = (kind: string, key: string, body: unknown, at: number) =>
        insert.run(
          PARTITION,
          INCARNATION,
          repository,
          kind,
          key,
          ++revision,
          JSON.stringify(body),
          at,
        );
      for (let i = 0; i < launches; i++)
        add(
          "launch",
          `l${i}`,
          {
            id: `l${i}`,
            action: "drive",
            createdAt: new Date(T0 + i * 1000).toISOString(),
          },
          T0 + i,
        );
      for (let i = 0; i < pickups; i++)
        add(
          "pickup-progress",
          `p${i}`,
          { id: `p${i}`, item: `item-${i}` },
          T0 + i,
        );
      for (let i = 0; i < noise; i++) {
        add("outcome", `o${i}`, { n: i }, T0 + i);
        add("receipt", `r${i}`, { n: i }, T0 + i);
      }
      add(
        "line",
        LATEST_LINE_KEY,
        {
          runId: "run-1",
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:00:01.000Z",
          plugin: null,
          exitStatus: 0,
          needs: [],
          repo: {
            slug: repository,
            path: "/work",
            stages: [],
            failedReads: [],
            notes: [],
          },
        },
        T0,
      );
    })();
  };
  return { sqlite, storage: createStorage(sqlite.db, sqlite), seed };
}

const rebuild = (
  storage: ReturnType<typeof open>["storage"],
  repositories?: readonly string[],
) =>
  storage.run(context, PARTITION, rebuildHostProjections, {
    host: "busy-host",
    incarnation: INCARNATION,
    ...(repositories ? { repositories } : {}),
    now: T0,
  });

test("a projection holds the newest rows of each kind however much history the hub keeps", async () => {
  const { sqlite, storage, seed } = open();
  try {
    seed("acme/widgets", LAUNCHES, PICKUPS, NOISE);
    const started = performance.now();
    const rebuilt = await rebuild(storage, ["acme/widgets"]);
    const elapsed = performance.now() - started;
    if (!rebuilt.ok) throw new Error(rebuilt.failure.reason);
    const [projection] = rebuilt.value;
    expect(projection?.foldVersion).toBe(FOLD_VERSION);
    expect(projection?.line?.runId).toBe("run-1");
    expect(projection?.launches).toHaveLength(PROJECTION_ROW_LIMITS.launch);
    expect(projection?.pickups).toHaveLength(
      PROJECTION_ROW_LIMITS["pickup-progress"],
    );
    const ids = new Set(projection?.launches.map((l) => l.id));
    for (let i = LAUNCHES - PROJECTION_ROW_LIMITS.launch; i < LAUNCHES; i++)
      expect(ids.has(`l${i}`)).toBe(true);
    expect(ids.has("l0")).toBe(false);
    const pickupIds = new Set(projection?.pickups.map((p) => p.id));
    expect(pickupIds.has(`p${PICKUPS - 1}`)).toBe(true);
    expect(pickupIds.has("p0")).toBe(false);
    // Generous: the work is bounded by the limits, not the history.
    expect(elapsed).toBeLessThan(5_000);
  } finally {
    sqlite.close();
  }
});

test("a rebuild with no named repositories rebuilds each repository that has projection rows, and no other", async () => {
  const { sqlite, storage, seed } = open();
  try {
    seed("acme/widgets", 10, 10, 100);
    seed("acme/gadgets", 5, 0, 0);
    sqlite.client
      .prepare(
        "INSERT INTO hub_reports (partition, incarnation, repository, kind, key, generation, revision, body, reported_at) VALUES (?, ?, 'acme/only-receipts', 'receipt', 'r', 1, 1, '{}', ?)",
      )
      .run(PARTITION, INCARNATION, T0);
    const rebuilt = await rebuild(storage);
    if (!rebuilt.ok) throw new Error(rebuilt.failure.reason);
    expect(rebuilt.value.map((p) => p.repository)).toEqual([
      "acme/gadgets",
      "acme/widgets",
    ]);
    expect(rebuilt.value[0]?.launches).toHaveLength(5);
    expect(rebuilt.value[1]?.launches).toHaveLength(10);
    expect(rebuilt.value[1]?.pickups).toHaveLength(10);
  } finally {
    sqlite.close();
  }
});
