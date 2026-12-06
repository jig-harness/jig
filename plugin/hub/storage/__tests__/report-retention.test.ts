import { expect, test } from "bun:test";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { readCheckpoint, writeReport } from "../../core/host-operations.ts";
import { DAY_MS, type ReportRecord } from "../../core/host-wire.ts";
import { hostPartition } from "../../core/partitions.ts";
import { TRIM_JOB } from "../../core/trimming.ts";
import { jobHandlers } from "../../process/jobs.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../storage.ts";

const record = {
  repository: "acme/widgets",
  kind: "correspondence",
  key: "comment",
  generation: 1,
  revision: 1,
  body: { text: "example" },
};

test("the sweep expires superseded incarnations and aging report bodies without losing acknowledgements", async () => {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  try {
    const storage = createStorage(sqlite.db, sqlite);
    const ports = Object.assign(fakePorts(), { storage });
    const partition = hostPartition("reporting-host");
    const context = {
      unit: "report-retention",
      signal: new AbortController().signal,
      deadlineAt: Number.MAX_SAFE_INTEGER,
    };
    const handler = jobHandlers(ports, sqlite).get(TRIM_JOB);
    if (!handler) throw new Error("the trim job is absent");
    const copies = sqlite.client.query<{ incarnation: string }, []>(
      "SELECT incarnation FROM hub_reports WHERE body IS NOT NULL ORDER BY incarnation, key",
    );
    const write = (incarnation: string, revision = 1) =>
      page(incarnation, [{ ...record, revision }]);
    const page = (incarnation: string, records: ReportRecord[]) =>
      storage.run(context, partition, writeReport, {
        incarnation,
        records,
        now: ports.clock.now(),
      });
    const sweep = () =>
      handler(context, { job: TRIM_JOB, dueAt: ports.clock.now() });
    expect(await write("old")).toMatchObject({
      ok: true,
      value: { stale: false },
    });
    ports.advance(5 * DAY_MS);
    expect(await write("new")).toMatchObject({
      ok: true,
      value: { stale: false },
    });
    ports.advance(6 * DAY_MS);
    expect(await sweep()).toEqual({ ok: true, value: undefined });
    expect(copies.all()).toEqual([
      { incarnation: "new" },
      { incarnation: "old" },
    ]);

    ports.advance(DAY_MS + 1);
    expect(await sweep()).toEqual({ ok: true, value: undefined });
    expect(copies.all()).toEqual([{ incarnation: "new" }]);
    expect(
      await storage.run(context, partition, readCheckpoint, {
        incarnation: "old",
      }),
    ).toEqual({ ok: true, value: 1 });
    expect(await write("old", 2)).toEqual({ ok: true, value: { stale: true } });

    expect(await write("new", 2)).toEqual({
      ok: true,
      value: { stale: false, acknowledgement: 2 },
    });
    ports.advance(30 * DAY_MS + 1);
    expect(await sweep()).toEqual({ ok: true, value: undefined });
    expect(copies.all()).toEqual([]);
    expect(await write("new", 1)).toEqual({ ok: true, value: { stale: true } });
    expect(await write("new", 2)).toEqual({
      ok: true,
      value: { stale: false, acknowledgement: 2 },
    });
    expect(copies.all()).toEqual([]);
    const equal = { ...record, revision: 2 };
    const fresh = { ...record, key: "another-comment", revision: 3 };
    expect(await page("new", [equal, fresh])).toEqual({
      ok: true,
      value: { stale: false, acknowledgement: 3 },
    });
    expect(copies.all()).toEqual([{ incarnation: "new" }]);
    expect(
      await storage.run(context, partition, readCheckpoint, {
        incarnation: "new",
      }),
    ).toEqual({ ok: true, value: 3 });
  } finally {
    sqlite.close();
  }
});

test("the sweep removes receipts after seven days and acknowledges mixed replays without restoring them", async () => {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  try {
    const storage = createStorage(sqlite.db, sqlite);
    const ports = Object.assign(fakePorts(), { storage });
    const partition = hostPartition("reporting-host");
    const context = {
      unit: "report-retention",
      signal: new AbortController().signal,
      deadlineAt: Number.MAX_SAFE_INTEGER,
    };
    const handler = jobHandlers(ports, sqlite).get(TRIM_JOB);
    if (!handler) throw new Error("the trim job is absent");
    const expired = { ...record, kind: "receipt", key: "tick-old" };
    const current = { ...expired, key: "tick-current", revision: 3 };
    const write = (records: ReportRecord[]) =>
      storage.run(context, partition, writeReport, {
        incarnation: "current",
        records,
        now: ports.clock.now(),
      });
    const sweep = () =>
      handler(context, { job: TRIM_JOB, dueAt: ports.clock.now() });
    const copies = sqlite.client.query<{ key: string; held: number }, []>(
      "SELECT key, body IS NOT NULL AS held FROM hub_reports ORDER BY key",
    );
    expect(await write([expired, { ...record, revision: 2 }])).toEqual({
      ok: true,
      value: { stale: false, acknowledgement: 2 },
    });
    ports.advance(7 * DAY_MS);
    expect(await sweep()).toEqual({ ok: true, value: undefined });
    expect(copies.all()).toEqual([
      { key: "comment", held: 1 },
      { key: "tick-old", held: 1 },
    ]);

    ports.advance(1);
    expect(await sweep()).toEqual({ ok: true, value: undefined });
    expect(copies.all()).toEqual([{ key: "comment", held: 1 }]);
    expect(await write([expired, current])).toEqual({
      ok: true,
      value: { stale: false, acknowledgement: 3 },
    });
    expect(copies.all()).toEqual([
      { key: "comment", held: 1 },
      { key: "tick-current", held: 1 },
    ]);
  } finally {
    sqlite.close();
  }
});
