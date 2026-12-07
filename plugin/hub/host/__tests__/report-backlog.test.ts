import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeStateDb, stateDb } from "../../../dispatch/lib/state.ts";
import { emptyReport } from "../../../dispatch/lib/tick-context.ts";
import {
  type HubReportCounts,
  newRunId,
  writeReceipt,
} from "../../../dispatch/receipts.ts";
import { closeDatabase } from "../../../shared/records/db.ts";
import { currentMs, isoFromMs } from "../../../shared/time.ts";
import {
  DAY_MS,
  RECEIPT_RETENTION_MS,
  REPORT_BYTES,
} from "../../core/host-wire.ts";
import { type ReportPage, reportHostTick } from "../report.ts";
import { outboxBytes } from "../report-bound.ts";
import { BACKLOG_AGE_MS, hubReportCheck } from "../report-health.ts";

const roots: string[] = [];
const REPO = "example/allowed";
const hello = {
  knownIncarnation: false,
  acknowledgement: 0,
  repositories: [REPO],
};

function root(): string {
  const path = mkdtempSync(join(tmpdir(), "jig-hub-backlog-"));
  roots.push(path);
  return path;
}

afterEach(() => {
  for (const path of roots.splice(0)) {
    closeStateDb(path);
    closeDatabase(join(path, "hub-report.sqlite"));
    closeDatabase(join(path, "hub-report-observations.sqlite"));
    rmSync(path, { recursive: true, force: true });
  }
});

function outcome(path: string, key: string, at = currentMs()): void {
  stateDb(path)
    .query(`INSERT INTO log
    (key, kind, at, at_ms, repo, stage, bucket, reason, row)
    VALUES (?, 'event', ?, ?, ?, 'dispatch', '', '', ?)`)
    .run(key, isoFromMs(at), at, REPO, JSON.stringify({ key }));
}

/** A completed tick receipt for REPO, started `at`, whose repository section carries `padding`. */
function receipt(path: string, at: number, padding = ""): string {
  const started = Temporal.Instant.fromEpochMilliseconds(at);
  const runId = newRunId(started);
  writeReceipt(
    {
      version: 1,
      runId,
      startedAt: isoFromMs(at),
      finishedAt: isoFromMs(at),
      completed: true,
      apply: true,
      exitStatus: 0,
      repos: [{ ...emptyReport(REPO, padding || "fixture"), slug: REPO }],
    },
    path,
  );
  return runId;
}

function acknowledgeAll(pages: ReportPage[]) {
  return async (page: ReportPage) => {
    pages.push(page);
    return { acknowledgement: page.records.at(-1)?.revision ?? 0 };
  };
}

function outbox(path: string): Database {
  return new Database(join(path, "hub-report.sqlite"), { readonly: true });
}

function keys(path: string, sql: string): string[] {
  const db = outbox(path);
  try {
    return (db.query(sql).all() as { key: string }[]).map(({ key }) => key);
  } finally {
    db.close();
  }
}

/** The repositories the SQL names, in its order, bound to `params`. */
function repositories(
  path: string,
  sql: string,
  ...params: string[]
): string[] {
  const db = outbox(path);
  try {
    return db
      .query<{ repository: string }, string[]>(sql)
      .all(...params)
      .map(({ repository }) => repository);
  } finally {
    db.close();
  }
}

test("receipts older than the hub keeps receipts are neither sent nor kept", async () => {
  const path = root();
  const now = currentMs();
  const old = receipt(path, now - RECEIPT_RETENTION_MS - 60_000);
  const fresh = receipt(path, now - DAY_MS);
  // A receipt numbered while it was fresh, and never acknowledged.
  await reportHostTick(path, hello, async () => null);
  const staleNumbered = "stale-numbered";
  const db = new Database(join(path, "hub-report.sqlite"));
  db.query(`INSERT INTO report_records
    (repository, kind, key, generation, revision, body, observed_at)
    VALUES (?, 'receipt', ?, 0, 1000, '{}', ?)`).run(
    REPO,
    staleNumbered,
    now - RECEIPT_RETENTION_MS - 1,
  );
  db.close();

  const pages: ReportPage[] = [];
  let counts: HubReportCounts | undefined;
  const sent = await reportHostTick(path, hello, acknowledgeAll(pages), (c) => {
    counts = c;
  });
  expect(sent.ok).toBe(true);
  const sentKeys = pages.flatMap((page) => page.records.map((r) => r.key));
  expect(sentKeys).toContain(fresh);
  expect(sentKeys).not.toContain(old);
  expect(sentKeys).not.toContain(staleNumbered);
  const kept = keys(
    path,
    "SELECT key FROM report_records UNION ALL SELECT key FROM report_receipts",
  );
  expect(kept).not.toContain(old);
  expect(kept).not.toContain(staleNumbered);
  expect(counts?.expired).toBe(1);
});

test("a changed outcome is sent and acknowledged on the next tick ahead of a receipt backlog", async () => {
  const path = root();
  const now = currentMs();
  // Each receipt fills about a third of a page.
  for (let index = 0; index < 30; index++)
    receipt(path, now - (index + 1) * 60_000, "x".repeat(REPORT_BYTES / 3));
  // The hub takes one page, then defers the rest, tick after tick.
  const first: ReportPage[] = [];
  let calls = 0;
  await reportHostTick(path, hello, async (page) => {
    if (calls++ > 0) return null;
    first.push(page);
    return { acknowledgement: page.records.at(-1)?.revision ?? 0 };
  });
  expect(first[0]?.records.every((r) => r.kind === "receipt")).toBe(true);
  const checkpoint = first[0]?.records.at(-1)?.revision ?? 0;

  outcome(path, "changed");
  const next: ReportPage[] = [];
  await reportHostTick(
    path,
    { ...hello, knownIncarnation: true, acknowledgement: checkpoint },
    async (page) => {
      next.push(page);
      return next.length > 1
        ? null
        : { acknowledgement: page.records.at(-1)?.revision ?? 0 };
    },
  );
  expect(next[0]?.records.map((r) => r.kind)).toEqual(["outcome"]);
  expect(next[0]?.records[0]?.key).toBe("changed");
  // Then the receipts, the newest first.
  const receipts = next[1]?.records ?? [];
  expect(receipts.length).toBeGreaterThan(0);
  const started = receipts.map(
    (r) => (r.body as { startedAt: string }).startedAt,
  );
  expect(started).toEqual([...started].sort().reverse());
});

test("each tick's counts carry the records and bytes staged and acknowledged", async () => {
  const path = root();
  outcome(path, "one");
  outcome(path, "two");
  receipt(path, currentMs() - 60_000);
  const measured: HubReportCounts[] = [];
  await reportHostTick(path, hello, acknowledgeAll([]), (counts) =>
    measured.push(counts),
  );
  const [counts] = measured;
  expect(counts?.staged.records).toBe(3);
  expect(counts?.staged.bytes).toBeGreaterThan(0);
  expect(counts?.acknowledged).toEqual(counts?.staged);
  expect(counts?.waiting).toBe(0);
  expect(counts?.acknowledgement).toBe(counts?.revision ?? -1);

  outcome(path, "three");
  await reportHostTick(
    path,
    {
      ...hello,
      knownIncarnation: true,
      acknowledgement: counts?.acknowledgement ?? 0,
    },
    async () => null,
    (later) => measured.push(later),
  );
  expect(measured[1]?.staged.records).toBe(1);
  expect(measured[1]?.acknowledged).toEqual({ records: 0, bytes: 0 });
  expect(measured[1]?.waiting).toBe(1);
});

test("the doctor fails a queue whose oldest waiting record is older than its threshold, naming the revisions and the age", async () => {
  const path = root();
  const now = currentMs();
  outcome(path, "stuck", now - 2 * DAY_MS);
  await reportHostTick(path, hello, async () => null);
  const check = hubReportCheck(path, now, true);
  expect(check.status).toBe("fail");
  expect(check.detail).toContain("acknowledged revision 0 of 1 staged");
  expect(check.detail).toContain("observed 48 h ago");
  expect(check.detail).toContain(
    `older than ${Math.round(BACKLOG_AGE_MS / 3_600_000)} h`,
  );

  await reportHostTick(path, hello, acknowledgeAll([]));
  expect(hubReportCheck(path, now, true).status).toBe("pass");
  expect(hubReportCheck(root(), now, true).status).toBe("skip");
  expect(hubReportCheck(path, now, false).status).toBe("skip");
});

test("a record too large for any page is passed over, so the queue moves on", async () => {
  const path = root();
  outcome(path, "first");
  await reportHostTick(path, hello, async () => null);
  const db = new Database(join(path, "hub-report.sqlite"));
  db.query("UPDATE report_records SET revision = 2 WHERE key = 'first'").run();
  db.query(`INSERT INTO report_records
    (repository, kind, key, generation, revision, body, observed_at)
    VALUES (?, 'outcome', 'huge', 0, 1, ?, ?)`).run(
    REPO,
    JSON.stringify({ wide: "x".repeat(REPORT_BYTES) }),
    currentMs(),
  );
  db.query("UPDATE report_state SET revision = 2").run();
  db.close();
  const pages: ReportPage[] = [];
  const sent = await reportHostTick(path, hello, acknowledgeAll(pages));
  expect(pages.flatMap((page) => page.records.map((r) => r.key))).toEqual([
    "first",
  ]);
  expect(sent.ok ? null : sent.failure.code).toBe("oversized-report-record");
});

test("expired receipts' space is given back to the disk", async () => {
  const path = root();
  const now = currentMs();
  await reportHostTick(path, hello, async () => null);
  const db = new Database(join(path, "hub-report.sqlite"));
  const put = db.query(`INSERT INTO report_records
    (repository, kind, key, generation, revision, body, observed_at)
    VALUES (?, 'receipt', ?, 0, ?, ?, ?)`);
  const body = JSON.stringify({ wide: "x".repeat(512 * 1024) });
  for (let index = 1; index <= 64; index++)
    put.run(REPO, `old-${index}`, index, body, now - RECEIPT_RETENTION_MS - 1);
  db.close();
  closeDatabase(join(path, "hub-report.sqlite"));
  const before = statSync(join(path, "hub-report.sqlite")).size;
  expect(before).toBeGreaterThan(30 * 1024 * 1024);

  await reportHostTick(path, hello, acknowledgeAll([]));
  closeDatabase(join(path, "hub-report.sqlite"));
  const after = statSync(join(path, "hub-report.sqlite")).size;
  expect(after).toBeLessThan(before / 4);
});

test("only receipts the hub never acknowledged count as expired", async () => {
  const path = root();
  const now = currentMs();
  receipt(path, now - DAY_MS);
  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, acknowledgeAll(pages));
  const acknowledged = pages.at(-1)?.records.at(-1)?.revision ?? 0;
  const db = new Database(join(path, "hub-report.sqlite"));
  db.query(
    "UPDATE report_records SET observed_at = ? WHERE kind = 'receipt'",
  ).run(now - RECEIPT_RETENTION_MS - 1);
  db.query(`INSERT INTO report_receipts (repository, key, body, observed_at)
    VALUES (?, 'waiting', '{}', ?)`).run(REPO, now - RECEIPT_RETENTION_MS - 1);
  db.close();
  let counts: HubReportCounts | undefined;
  await reportHostTick(
    path,
    { ...hello, knownIncarnation: true, acknowledgement: acknowledged },
    acknowledgeAll([]),
    (c) => {
      counts = c;
    },
  );
  expect(counts?.expired).toBe(1);
  expect(keys(path, "SELECT key FROM report_receipts")).not.toContain(
    "waiting",
  );
});

test("a waiting receipt too large for any page is dropped, and older receipts are still sent", async () => {
  const path = root();
  const now = currentMs();
  const older = receipt(path, now - 2 * 60_000);
  await reportHostTick(path, hello, async () => null);
  const db = new Database(join(path, "hub-report.sqlite"));
  // Put the staged receipt back to waiting, behind a newer one too large to send.
  db.query(`INSERT INTO report_receipts (repository, key, body, observed_at)
    SELECT repository, key, body, observed_at FROM report_records WHERE kind = 'receipt'`).run();
  db.query("DELETE FROM report_records WHERE kind = 'receipt'").run();
  db.query(`INSERT INTO report_receipts (repository, key, body, observed_at)
    VALUES (?, 'huge', ?, ?)`).run(
    REPO,
    JSON.stringify({ wide: "x".repeat(REPORT_BYTES) }),
    now - 60_000,
  );
  db.close();
  const pages: ReportPage[] = [];
  const sent = await reportHostTick(path, hello, acknowledgeAll(pages));
  expect(pages.flatMap((page) => page.records.map((r) => r.key))).toEqual([
    older,
  ]);
  expect(sent.ok ? null : sent.failure.code).toBe("oversized-report-record");
  expect(keys(path, "SELECT key FROM report_receipts")).toEqual([]);
});

test("an unacknowledged receipt older than the general retention is still counted as expired", async () => {
  const path = root();
  const now = currentMs();
  await reportHostTick(path, hello, async () => null);
  const db = new Database(join(path, "hub-report.sqlite"));
  db.query(`INSERT INTO report_records
    (repository, kind, key, generation, revision, body, observed_at)
    VALUES (?, 'receipt', 'ancient', 0, 1000, '{}', ?)`).run(
    REPO,
    now - 31 * DAY_MS,
  );
  db.close();
  let counts: HubReportCounts | undefined;
  await reportHostTick(
    path,
    hello,
    async () => null,
    (c) => {
      counts = c;
    },
  );
  expect(counts?.expired).toBe(1);
});

test("a receipt oversized for a page is reported once even when the hub defers", async () => {
  const path = root();
  receipt(path, currentMs() - 60_000, "x".repeat(REPORT_BYTES + 1000));
  const first = await reportHostTick(path, hello, async () => null);
  expect(first.ok ? null : first.failure.code).toBe("oversized-report-record");
  // The rejected file is not read and rejected again on later ticks of a hub
  // that still knows this incarnation; one that lost its state reads it
  // again and rejects it once more.
  const second = await reportHostTick(
    path,
    { ...hello, knownIncarnation: true },
    async () => null,
  );
  expect(second.ok).toBe(true);
});

test("the outbox is kept under its byte bound by dropping the oldest receipts, keeping current-state records and counting the drop", async () => {
  const path = root();
  const now = currentMs();
  outcome(path, "old-outcome", now - 2 * DAY_MS);
  outcome(path, "new-outcome", now - 60_000);
  const padding = "x".repeat(256 * 1024);
  const runs: string[] = [];
  for (let index = 0; index < 8; index++)
    runs.push(receipt(path, now - (index + 1) * 60 * 60_000, padding));
  // Room for the outcomes and about three receipts.
  const limit = Math.round(3.5 * padding.length);
  let counts: HubReportCounts | undefined;
  await reportHostTick(
    path,
    hello,
    async () => null,
    (c) => {
      counts = c;
    },
    { outboxBytes: limit, reportedBy: runs[0] },
  );
  const db = outbox(path);
  try {
    // Live pages, which a dropped body frees to within a page or so.
    expect(outboxBytes(db)).toBeLessThanOrEqual(limit + 16 * 1024);
  } finally {
    db.close();
  }
  const outcomes = keys(
    path,
    "SELECT key FROM report_records WHERE kind = 'outcome' ORDER BY key",
  );
  expect(outcomes).toEqual(["new-outcome", "old-outcome"]);
  const receipts = keys(
    path,
    "SELECT key FROM report_receipts UNION ALL SELECT key FROM report_records WHERE kind = 'receipt'",
  );
  // The newest receipts are kept, the oldest dropped.
  expect(receipts.length).toBeGreaterThan(0);
  expect(receipts.length).toBeLessThan(runs.length);
  expect(new Set(receipts)).toEqual(new Set(runs.slice(0, receipts.length)));
  const dropped = runs.length - receipts.length;
  expect(counts?.dropped?.records).toBe(dropped);
  expect(counts?.dropped?.bytes).toBeGreaterThan(dropped * padding.length);
  expect(counts?.waiting).toBe(2 + receipts.length);

  // A dropped receipt's file is not staged again on the next tick of a hub
  // that still knows this incarnation; one that lost its state reads it
  // again.
  let later: HubReportCounts | undefined;
  await reportHostTick(
    path,
    { ...hello, knownIncarnation: true },
    async () => null,
    (c) => {
      later = c;
    },
    { outboxBytes: limit },
  );
  expect(later?.staged.records).toBe(0);
  expect(later?.dropped).toEqual({ records: 0, bytes: 0 });
});

test("acknowledged receipts are dropped for the byte bound before any waiting record, and not counted as a loss", async () => {
  const path = root();
  const now = currentMs();
  const padding = "x".repeat(256 * 1024);
  const sent = receipt(path, now - 2 * 60 * 60_000, padding);
  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, acknowledgeAll(pages));
  const acknowledgement = pages.at(-1)?.records.at(-1)?.revision ?? 0;
  const waiting = receipt(path, now - 60 * 60_000, padding);
  let counts: HubReportCounts | undefined;
  await reportHostTick(
    path,
    { ...hello, knownIncarnation: true, acknowledgement },
    async () => null,
    (c) => {
      counts = c;
    },
    { outboxBytes: Math.round(1.5 * padding.length) },
  );
  const kept = keys(
    path,
    "SELECT key FROM report_receipts UNION ALL SELECT key FROM report_records WHERE kind = 'receipt'",
  );
  expect(kept).toEqual([waiting]);
  expect(kept).not.toContain(sent);
  expect(counts?.dropped).toEqual({ records: 0, bytes: 0 });
});

test("a hub that lost its state replays receipts dropped for the byte bound", async () => {
  const path = root();
  const now = currentMs();
  const padding = "x".repeat(256 * 1024);
  const runs: string[] = [];
  for (let index = 0; index < 4; index++)
    runs.push(receipt(path, now - (index + 1) * 60_000, padding));
  // Room for about one receipt: the bound drops the oldest three.
  const tight = Math.round(1.5 * padding.length);
  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, acknowledgeAll(pages), undefined, {
    outboxBytes: tight,
  });
  const kept = keys(
    path,
    "SELECT key FROM report_receipts UNION ALL SELECT key FROM report_records WHERE kind = 'receipt'",
  );
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(runs.length);
  const dropped = runs.filter((run) => !kept.includes(run));
  expect(dropped.length).toBeGreaterThan(0);

  // The hub loses its state: the receipts dropped for the bound are read
  // from their files again, and with room for them they stay.
  let counts: HubReportCounts | undefined;
  const replay: ReportPage[] = [];
  await reportHostTick(path, hello, acknowledgeAll(replay), (c) => {
    counts = c;
  });
  expect(counts?.staged.records).toBe(dropped.length);
  expect(replay.flatMap((page) => page.records.map((r) => r.key))).toEqual(
    expect.arrayContaining(dropped),
  );
  const after = keys(
    path,
    "SELECT key FROM report_receipts UNION ALL SELECT key FROM report_records WHERE kind = 'receipt'",
  );
  expect(new Set(after)).toEqual(new Set(runs));
  expect(
    keys(path, "SELECT repository AS key FROM report_rejected_receipt_repos"),
  ).toEqual([]);
});

test("a receipt whose one repository's row the bound dropped keeps the other's amendment and replays the dropped row on reset", async () => {
  const path = root();
  const now = currentMs();
  const SECOND = "example/second";
  const both = { ...hello, repositories: [REPO, SECOND] };
  const known = { ...both, knownIncarnation: true };
  const at = now - 60_000;
  const runId = newRunId(Temporal.Instant.fromEpochMilliseconds(at));
  const big = "x".repeat(512 * 1024);
  const write = (second: string) =>
    writeReceipt(
      {
        version: 1,
        runId,
        startedAt: isoFromMs(at),
        finishedAt: isoFromMs(at),
        completed: true,
        apply: true,
        exitStatus: 0,
        repos: [
          { ...emptyReport(REPO, big), slug: REPO },
          { ...emptyReport(SECOND, second), slug: SECOND },
        ],
      },
      path,
    );
  // A numbered outcome keeps the drain from numbering the waiting receipt,
  // so the bound meets both of its rows waiting.
  outcome(path, "kept");
  write("second");
  await reportHostTick(path, both, async () => null);
  const live = outbox(path);
  let bytes: number;
  try {
    bytes = outboxBytes(live);
  } finally {
    live.close();
  }
  // The bound drops the first repository's row alone.
  let counts: HubReportCounts | undefined;
  await reportHostTick(
    path,
    known,
    async () => null,
    (c) => {
      counts = c;
    },
    { outboxBytes: bytes - 256 * 1024 },
  );
  expect(counts?.dropped?.records).toBe(1);
  expect(
    repositories(
      path,
      "SELECT repository FROM report_rejected_receipt_repos WHERE key = ? ORDER BY repository",
      runId,
    ),
  ).toEqual([REPO]);
  expect(
    repositories(
      path,
      "SELECT repository FROM report_receipts WHERE key = ? ORDER BY repository",
      runId,
    ),
  ).toEqual([SECOND]);
  // An amendment reaches the surviving row alone: the rejection is per
  // repository, so the file is read and only the second repository's row is
  // staged again with its changed body.
  write("amended");
  await reportHostTick(
    path,
    known,
    async () => null,
    (c) => {
      counts = c;
    },
  );
  expect(counts?.staged.records).toBe(1);
  expect(
    repositories(
      path,
      "SELECT repository FROM report_rejected_receipt_repos WHERE key = ? ORDER BY repository",
      runId,
    ),
  ).toEqual([REPO]);
  const amended = outbox(path);
  try {
    expect(
      amended
        .query<{ body: string }, [string, string]>(
          "SELECT body FROM report_receipts WHERE repository = ? AND key = ?",
        )
        .get(SECOND, runId)?.body,
    ).toContain("amended");
  } finally {
    amended.close();
  }
  // The hub loses its state: the marked run's staged rows go with its
  // markers, so the file reads as new and every repository's row is
  // replayed, the dropped one from its file.
  const replay: ReportPage[] = [];
  await reportHostTick(path, both, acknowledgeAll(replay));
  expect(
    replay
      .flatMap((page) => page.records)
      .filter((record) => record.kind === "receipt" && record.key === runId)
      .map((record) => record.repository),
  ).toEqual([REPO, SECOND]);
  expect(
    repositories(
      path,
      "SELECT repository FROM report_rejected_receipt_repos WHERE key = ?",
      runId,
    ),
  ).toEqual([]);
  expect(
    repositories(
      path,
      "SELECT repository FROM report_records WHERE kind = 'receipt' AND key = ? ORDER BY repository",
      runId,
    ),
  ).toEqual([REPO, SECOND]);
});

test("a loss no receipt recorded reaches a later receipt, and clears only against a written one", async () => {
  const path = root();
  const now = currentMs();
  const padding = "x".repeat(256 * 1024);
  receipt(path, now - 120_000, padding);
  receipt(path, now - 60_000, padding);
  // The drain fails after the bound already dropped a receipt, so no receipt
  // records the loss this tick.
  const failed = await reportHostTick(
    path,
    hello,
    async () => {
      throw new Error("the hub call failed");
    },
    undefined,
    { outboxBytes: Math.round(1.5 * padding.length) },
  );
  expect(failed.ok).toBe(false);
  const known = { ...hello, knownIncarnation: true };
  // The next tick hands the loss to its receipt and names its run, but the
  // tick stops before that receipt file is written: the loss stays pending
  // and the tick after reports it again.
  const unwritten = newRunId(Temporal.Now.instant());
  let counts: HubReportCounts | undefined;
  await reportHostTick(
    path,
    known,
    async () => null,
    (c) => {
      counts = c;
    },
    { reportedBy: unwritten },
  );
  expect(counts?.dropped?.records).toBe(1);
  expect(counts?.dropped?.bytes).toBeGreaterThan(0);
  await reportHostTick(
    path,
    known,
    async () => null,
    (c) => {
      counts = c;
    },
  );
  expect(counts?.dropped?.records).toBe(1);
  // A tick whose receipt file is written clears the accounting: the next
  // report settles against that file and reports no loss again.
  const written = receipt(path, now - 30_000);
  await reportHostTick(
    path,
    known,
    async () => null,
    (c) => {
      counts = c;
    },
    { reportedBy: written },
  );
  expect(counts?.dropped?.records).toBe(1);
  let later: HubReportCounts | undefined;
  await reportHostTick(
    path,
    known,
    async () => null,
    (c) => {
      later = c;
    },
  );
  expect(later?.dropped).toEqual({ records: 0, bytes: 0 });
});

test("a bound the receipts cannot reach is carried on the receipt", async () => {
  const path = root();
  outcome(path, "kept");
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    let counts: HubReportCounts | undefined;
    await reportHostTick(
      path,
      hello,
      async () => null,
      (c) => {
        counts = c;
      },
      { outboxBytes: 4 * 1024 },
    );
    expect(counts?.overbound).toBeGreaterThan(0);
    expect(counts?.dropped).toEqual({ records: 0, bytes: 0 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /above its byte bound with no receipts left to drop/,
      ),
    );
  } finally {
    warn.mockRestore();
  }
});

test("a drain the caller defers is marked deferred while records wait; a failed one is not", async () => {
  const path = root();
  outcome(path, "one");
  let counts: HubReportCounts | undefined;
  await reportHostTick(
    path,
    hello,
    async () => "deferred",
    (c) => {
      counts = c;
    },
  );
  expect(counts?.deferred).toBe(true);
  expect(counts?.waiting).toBe(1);
  await reportHostTick(
    path,
    hello,
    async () => null,
    (c) => {
      counts = c;
    },
  );
  expect(counts?.deferred).toBeUndefined();
  await reportHostTick(path, hello, acknowledgeAll([]), (c) => {
    counts = c;
  });
  expect(counts?.deferred).toBeUndefined();
  expect(counts?.waiting).toBe(0);
});

test("an offline tick stages and expires records before hello reconciles the scope", async () => {
  const path = root();
  const now = currentMs();
  receipt(path, now - RECEIPT_RETENTION_MS + 60_000);
  const pages: ReportPage[] = [];
  expect((await reportHostTick(path, hello, async () => "deferred")).ok).toBe(
    true,
  );
  outcome(path, "offline");
  receipt(path, now);
  const counts: HubReportCounts[] = [];
  const clock = spyOn(Temporal.Now, "instant").mockReturnValue(
    Temporal.Instant.fromEpochMilliseconds(now + 120_000),
  );
  try {
    expect(
      (
        await reportHostTick(
          path,
          { offlineRepositories: [REPO] },
          undefined,
          (value) => counts.push(value),
        )
      ).ok,
    ).toBe(true);
  } finally {
    clock.mockRestore();
  }
  expect(counts).toEqual([
    expect.objectContaining({
      staged: expect.objectContaining({ records: 2 }),
      expired: 1,
      acknowledgement: 0,
      waiting: 2,
      deferred: true,
    }),
  ]);

  expect(
    (
      await reportHostTick(
        path,
        {
          ...hello,
          knownIncarnation: true,
          repositories: [],
        },
        acknowledgeAll(pages),
      )
    ).ok,
  ).toBe(true);
  expect(pages).toEqual([]);
});

test("hello can acknowledge a numbered receipt after an offline tick", async () => {
  const path = root();
  receipt(path, currentMs());
  let revision = 0;
  await reportHostTick(path, hello, async ({ records }) => {
    revision = records.at(-1)?.revision ?? 0;
    return null;
  });
  expect(revision).toBeGreaterThan(0);

  await reportHostTick(path, { offlineRepositories: [REPO] }, undefined);
  const pages: ReportPage[] = [];
  await reportHostTick(
    path,
    { ...hello, knownIncarnation: true, acknowledgement: revision },
    acknowledgeAll(pages),
  );
  expect(pages).toEqual([]);
});

test("the offline byte bound includes numbered receipts and preserves their revisions for hello", async () => {
  const path = root();
  const now = currentMs();
  const padding = "x".repeat(256 * 1024);
  const numbered = receipt(path, now - 120_000, padding);
  let revision = 0;
  await reportHostTick(path, hello, async ({ records }) => {
    revision = records.at(-1)?.revision ?? 0;
    return null;
  });
  expect(revision).toBeGreaterThan(0);
  const waiting = receipt(path, now - 60_000, padding);

  let counts: HubReportCounts | undefined;
  const offline = await reportHostTick(
    path,
    { offlineRepositories: [REPO] },
    undefined,
    (value) => {
      counts = value;
    },
    { outboxBytes: Math.round(1.5 * padding.length) },
  );
  expect(offline.ok).toBe(true);
  expect(counts?.dropped?.records).toBe(1);
  const kept = keys(
    path,
    "SELECT key FROM report_receipts UNION ALL SELECT key FROM report_records WHERE kind = 'receipt'",
  );
  expect(kept).toEqual([waiting]);
  const state = outbox(path);
  try {
    expect(
      state
        .query<{ revision: number }, []>(
          "SELECT revision FROM report_state WHERE id = 1",
        )
        .get()?.revision,
    ).toBe(revision);
  } finally {
    state.close();
  }

  const pages: ReportPage[] = [];
  const reconnected = await reportHostTick(
    path,
    { ...hello, knownIncarnation: true, acknowledgement: revision },
    acknowledgeAll(pages),
  );
  expect(reconnected.ok).toBe(true);
  const sent = pages.flatMap((page) =>
    page.records.map((record) => record.key),
  );
  expect(sent).toContain(waiting);
  expect(sent).not.toContain(numbered);
});

test("restoring a configured repository stages its missing receipt row without a scope change", async () => {
  const path = root();
  const SECOND = "example/second";
  const both = { ...hello, repositories: [REPO, SECOND] };
  await reportHostTick(path, both, async () => null);
  const at = currentMs();
  const runId = newRunId(Temporal.Instant.fromEpochMilliseconds(at));
  writeReceipt(
    {
      version: 1,
      runId,
      startedAt: isoFromMs(at),
      finishedAt: isoFromMs(at),
      completed: true,
      apply: true,
      exitStatus: 0,
      repos: [
        { ...emptyReport(REPO, "first"), slug: REPO },
        { ...emptyReport(SECOND, "second"), slug: SECOND },
      ],
    },
    path,
  );
  await reportHostTick(path, { offlineRepositories: [REPO] }, undefined);
  expect(
    repositories(
      path,
      "SELECT repository FROM report_receipts WHERE key = ?",
      runId,
    ),
  ).toEqual([REPO]);

  const clock = spyOn(Temporal.Now, "instant").mockReturnValue(
    Temporal.Instant.fromEpochMilliseconds(at + 16 * 60_000),
  );
  try {
    await reportHostTick(
      path,
      { offlineRepositories: [REPO, SECOND] },
      undefined,
    );
  } finally {
    clock.mockRestore();
  }
  expect(
    repositories(
      path,
      `SELECT repository FROM report_receipts WHERE key = ?
      UNION SELECT repository FROM report_records WHERE kind = 'receipt' AND key = ?
      ORDER BY repository`,
      runId,
      runId,
    ),
  ).toEqual([REPO, SECOND]);
});
