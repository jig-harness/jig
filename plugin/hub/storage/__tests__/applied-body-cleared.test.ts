import { expect, test } from "bun:test";
import { admitDelivery } from "../../core/operations.ts";
import { repositoryPartition } from "../../core/partitions.ts";
import { writeWorld } from "../../core/world-operations.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const PARTITION = repositoryPartition("acme/widgets");
const T0 = 1_800_000_000_000;
const DELIVERY = {
  source: "github",
  deliveryId: "d-1",
  event: "push",
  receivedAt: T0,
  bodyHash: "hash-1",
  body: '{"a":1}',
  bodyBudget: 1024,
};

test("applying a delivery clears its body and size in the same update", async () => {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  try {
    const storage = createStorage(sqlite.db, sqlite);
    const context = {
      unit: "applied-body-cleared",
      signal: new AbortController().signal,
      deadlineAt: Number.MAX_SAFE_INTEGER,
    };
    const admitted = await storage.run(
      context,
      PARTITION,
      admitDelivery,
      DELIVERY,
    );
    expect(admitted.ok).toBe(true);
    const row = sqlite.client.query<
      { body: string | null; size: number; applied_at: number | null },
      []
    >("SELECT body, size, applied_at FROM webhook_bodies");
    expect(row.all()).toEqual([
      { body: DELIVERY.body, size: 7, applied_at: null },
    ]);
    const applied = await storage.run(context, PARTITION, writeWorld, {
      writes: [],
      now: T0 + 1000,
      read: null,
      applied: [DELIVERY],
    });
    expect(applied.ok).toBe(true);
    expect(row.all()).toEqual([{ body: null, size: 0, applied_at: T0 + 1000 }]);
  } finally {
    sqlite.close();
  }
});
