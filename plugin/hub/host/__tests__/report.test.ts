import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeStateDb,
  stateDb,
  statePath,
} from "../../../dispatch/lib/state.ts";
import { writeLine } from "../../../dispatch/lib/line-store.ts";
import type { LineSnapshot } from "../../../dispatch/lib/dashboard-contract.ts";
import { emptyReport } from "../../../dispatch/lib/tick-context.ts";
import {
  amendReceipt,
  newRunId,
  writeReceipt,
} from "../../../dispatch/receipts.ts";
import { closeDatabase } from "../../../shared/records/db.ts";
import { isoFromMs, currentMs } from "../../../shared/time.ts";
import { readLineReport, writeReport } from "../../core/host-operations.ts";
import {
  DRIVE_POLLS_CAPABILITY,
  DRIVE_POLLS_KIND,
  LATEST_LINE_KEY,
  LINE_PART_CAPABILITY,
  LINE_PART_KIND,
  LINE_PART_LIMIT,
  LINE_STAGED_MS,
  readReport,
  REPORT_BYTES,
  REPORT_LIMIT,
} from "../../core/host-wire.ts";
import { hostPartition } from "../../core/partitions.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../../storage/storage.ts";
import { countDrivePollsSaved } from "../drive-polls.ts";
import { refusedLines } from "../line-parts.ts";
import {
  hostIncarnation,
  hostReportObservations,
  observeHubPull,
  type ReportPage,
  reportHostTick,
  stageHostReportObservations,
} from "../report.ts";
import { REPORT_CAPABILITIES_MIGRATION } from "../report-scope.ts";

const roots: string[] = [];
const REPO = "example/allowed";
const hello = {
  knownIncarnation: false,
  acknowledgement: 0,
  repositories: [REPO],
};

function root(): string {
  const path = mkdtempSync(join(tmpdir(), "jig-hub-report-"));
  roots.push(path);
  return path;
}

afterEach(() => {
  for (const path of roots.splice(0)) {
    closeStateDb(path);
    closeDatabase(join(path, "hub-report.sqlite"));
    closeDatabase(join(path, "hub-report-observations.sqlite"));
    closeDatabase(join(path, "hub-drive-polls.sqlite"));
    rmSync(path, { recursive: true, force: true });
  }
});

function outcome(path: string, repo: string, key: string, body: object): void {
  const now = currentMs();
  stateDb(path)
    .query(`INSERT INTO log
    (key, kind, at, at_ms, repo, stage, bucket, reason, row)
    VALUES (?, 'event', ?, ?, ?, 'dispatch', '', '', ?)`)
    .run(key, isoFromMs(now), now, repo, JSON.stringify(body));
}

function collect(pages: ReportPage[]) {
  return async (page: ReportPage) => {
    pages.push(page);
    const last = page.records.at(-1);
    if (last === undefined) throw new Error("the host sent an empty page");
    return { acknowledgement: last.revision };
  };
}

test("pages survive restart and repeat safely when an answer disappears", async () => {
  const path = root();
  for (let index = 0; index < REPORT_LIMIT + 1; index++)
    outcome(path, REPO, String(index), { index });
  const first: ReportPage[] = [];
  await reportHostTick(path, hello, async (page) => {
    first.push(page);
    return null;
  });
  const firstPage = first[0];
  expect(first).toHaveLength(1);
  expect(firstPage?.records).toHaveLength(REPORT_LIMIT);
  closeDatabase(join(path, "hub-report.sqlite"));

  const retry: ReportPage[] = [];
  await reportHostTick(path, hello, collect(retry));
  expect(retry).toHaveLength(2);
  expect(retry[0]).toEqual(firstPage);
  expect(retry[1]?.records).toHaveLength(1);
  const known = {
    ...hello,
    knownIncarnation: true,
    acknowledgement: REPORT_LIMIT + 1,
  };
  await reportHostTick(path, known, collect(retry));
  expect(retry).toHaveLength(2);

  const reset: ReportPage[] = [];
  await reportHostTick(path, hello, collect(reset));
  expect(reset).toEqual(retry);
  closeStateDb(path);
  rmSync(statePath(path));
  expect(hostIncarnation(path)).not.toEqual(firstPage?.incarnation);
  await reportHostTick(path, hello, collect(reset));
  expect(reset).toHaveLength(2);
});

test("respects repository scope and revisions order changed bodies at the same generation", async () => {
  const path = root();
  const shown = hostReportObservations(["Example/Allowed"]);
  shown.run(() => {
    observeHubPull(REPO, 6, [{ id: 8, body: "first" }], {
      kind: "ledger",
      ledger: { generation: 4, title: "before" } as { generation: number },
    });
    observeHubPull("example/private", 7, [{ id: 9, body: "private" }]);
  });
  outcome(path, "example/private", "r", { note: "private" });
  outcome(path, "Example/Allowed", "r-visible", {
    note: "allowed",
    transcript: "/private/local/path",
  });
  const first: ReportPage[] = [];
  expect(stageHostReportObservations(path, shown.records).ok).toBe(true);
  await reportHostTick(path, hello, collect(first));
  const records = first[0]?.records ?? [];
  expect(records).toHaveLength(3);
  expect(records.every((row) => row.repository === REPO)).toBe(true);
  expect(JSON.stringify(records)).not.toContain("private");
  const changed = hostReportObservations([REPO]);
  changed.run(() => {
    observeHubPull(REPO, 6, [{ id: 8, body: "first" }], {
      kind: "ledger",
      ledger: { generation: 4, title: "after" } as { generation: number },
    });
  });
  expect(stageHostReportObservations(path, changed.records).ok).toBe(true);
  const next: ReportPage[] = [];
  await reportHostTick(
    path,
    {
      ...hello,
      knownIncarnation: true,
      acknowledgement: records.at(-1)?.revision ?? 0,
    },
    collect(next),
  );
  expect(next[0]?.records).toEqual([
    {
      repository: REPO,
      kind: "drive-ledger",
      key: "6",
      revision: records.length + 1,
      generation: 4,
      body: { generation: 4, title: "after" },
    },
  ]);
});

const lineHello = { ...hello, capabilities: [LINE_PART_CAPABILITY] };

function line(path: string, runId: string, reason: string, count: number) {
  const at = isoFromMs(currentMs());
  const needs: LineSnapshot["needs"] = Array.from(
    { length: count },
    (_, index) => ({
      cause: "epic-plan",
      stage: "pickup",
      repo: REPO,
      target: `#${index + 1}`,
      since: at,
      reason,
      pr: null,
      item: null,
      url: null,
      title: null,
      decisions: [],
      notified: null,
      workspaces: [],
    }),
  );
  writeLine(
    {
      version: 1,
      runId,
      startedAt: at,
      finishedAt: at,
      exitStatus: 0,
      apply: true,
      applyWithheld: null,
      intervalMs: 300_000,
      longestTickMs: 60_000,
      plugin: null,
      accounts: [],
      lastAccount: null,
      sessions: [],
      needs,
      queue: [],
      repos: [
        {
          slug: REPO,
          path: "",
          refused: null,
          stages: [],
          failedReads: [],
          notes: [],
        },
      ],
    },
    "{}",
    path,
  );
  return needs;
}

function hubCopy(path: string) {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  const storage = createStorage(sqlite.db, sqlite);
  const context = {
    unit: "report-line",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  const partition = hostPartition("reporting-host");
  const incarnation = hostIncarnation(path);
  let offset = 0;
  const store = (page: ReportPage) => {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      REPORT_BYTES,
    );
    const input = readReport({ ...page });
    if (!input) throw new Error("the report wire reader refused this page");
    return storage.run(context, partition, writeReport, {
      ...input,
      now: currentMs() + offset,
    });
  };
  return {
    close: () => sqlite.close(),
    /** Moves the hub's clock `ms` ahead of the host's. */
    advance: (ms: number) => {
      offset += ms;
    },
    store,
    async accept(page: ReportPage) {
      const saved = await store(page);
      expect(saved).toMatchObject({ ok: true, value: { stale: false } });
      if (!saved.ok || saved.value.stale)
        throw new Error("the hub refused this page");
      const { acknowledgement, refused } = saved.value;
      return { acknowledgement, ...(refused ? { refused } : {}) };
    },
    read: () =>
      storage.run(context, partition, readLineReport, {
        incarnation,
        repository: REPO,
      }),
    partCount: () =>
      sqlite.client
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM hub_reports WHERE kind = ?",
        )
        .get(LINE_PART_KIND)?.count,
  };
}

test("reports a line whose needs exceed one page and switches the hub copy on its manifest", async () => {
  const path = root();
  const copy = hubCopy(path);
  try {
    const short = line(path, "short", "one need", 1);
    let acknowledgement = 0;
    const accept = async (page: ReportPage) => {
      const answer = await copy.accept(page);
      acknowledgement = answer.acknowledgement;
      return answer;
    };
    expect((await reportHostTick(path, lineHello, accept)).ok).toBe(true);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "short", needs: short },
    });

    const needs = line(path, "large", '🎄\n"'.repeat(4_000), 50);
    expect(Buffer.byteLength(JSON.stringify(needs))).toBeGreaterThan(
      REPORT_BYTES,
    );
    let pages = 0;
    const changed = await reportHostTick(
      path,
      { ...lineHello, knownIncarnation: true, acknowledgement },
      async (page) => {
        pages++;
        const answer = await accept(page);
        if (!page.records.some(({ key }) => key === LATEST_LINE_KEY))
          expect(await copy.read()).toMatchObject({
            ok: true,
            value: { runId: "short", needs: short },
          });
        return answer;
      },
    );
    expect(changed.ok).toBe(true);
    expect(pages).toBeGreaterThan(1);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "large", needs },
    });

    expect(
      readReport({
        incarnation: hostIncarnation(path),
        records: [
          {
            repository: REPO,
            kind: LINE_PART_KIND,
            key: "2:0",
            generation: 2,
            revision: acknowledgement + 1,
            body: { chunk: "{}" },
          },
        ],
      }),
    ).toBeNull();

    const partCount = copy.partCount();
    const incomplete = await copy.store({
      incarnation: hostIncarnation(path),
      records: [
        {
          repository: REPO,
          kind: LINE_PART_KIND,
          key: LATEST_LINE_KEY,
          generation: acknowledgement + 1,
          revision: acknowledgement + 2,
          body: { count: 1 },
        },
      ],
    });
    // A manifest its parts do not complete is acknowledged and refused, so
    // the host stages the line again instead of resending it forever.
    expect(incomplete).toEqual({
      ok: true,
      value: {
        stale: false,
        acknowledgement: acknowledgement + 2,
        refused: [
          {
            repository: REPO,
            generation: acknowledgement + 1,
            reason: "incomplete-line",
          },
        ],
      },
    });
    acknowledgement += 2;
    expect(copy.partCount()).toBe(partCount);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "large", needs },
    });

    const refusedLine = (count = 1) => {
      const generation = acknowledgement + 1;
      acknowledgement += count + 1;
      return {
        ok: true as const,
        value: {
          stale: false as const,
          acknowledgement,
          refused: [
            {
              repository: REPO,
              generation,
              reason: "incomplete-line" as const,
            },
          ],
        },
      };
    };
    const storeParts = (chunk: string, digestText = chunk, count = 1) => {
      const generation = acknowledgement + 1;
      const header = { repository: REPO, kind: LINE_PART_KIND, generation };
      return copy.store({
        incarnation: hostIncarnation(path),
        records: [
          ...Array.from({ length: count }, (_, index) => ({
            ...header,
            key: `${generation}:${index}`,
            revision: generation + index,
            body: { chunk: index === 0 ? chunk : "" },
          })),
          {
            ...header,
            key: LATEST_LINE_KEY,
            revision: generation + count,
            body: {
              count,
              digest: createHash("sha256").update(digestText).digest("hex"),
            },
          },
        ],
      });
    };
    const previous = await copy.read();
    if (!previous.ok || !previous.value)
      throw new Error("expected a stored line");
    const valid = JSON.stringify({
      ...previous.value,
      runId: "replacement",
      needs: [],
    });
    const corrupt = await storeParts(valid, "changed");
    expect(corrupt).toEqual(refusedLine());
    // A refused generation's parts are discarded with it.
    expect(copy.partCount()).toBe(partCount);

    const [need] = needs;
    const stored = previous.value.repo as Record<string, unknown>;
    for (const broken of [
      { needs: [null] },
      { needs: [{ ...need, decisions: [{}] }] },
      { needs: [{ ...need, pr: undefined }] },
      { needs: [{ ...need, notified: {} }] },
      { repo: { ...stored, failedReads: [{}] } },
    ])
      expect(
        await storeParts(
          JSON.stringify({ ...previous.value, needs: [], ...broken }),
        ),
      ).toEqual(refusedLine());
    // The parts an older sender staged go with its oversized manifest.
    const staged = copy.partCount();
    expect(await storeParts(valid, valid, LINE_PART_LIMIT + 1)).toEqual({
      ok: true,
      value: {
        stale: false,
        acknowledgement: acknowledgement + LINE_PART_LIMIT + 2,
        skipped: [
          {
            repository: REPO,
            generation: acknowledgement + 1,
            parts: LINE_PART_LIMIT + 1,
          },
        ],
      },
    });
    expect(copy.partCount()).toBe(staged);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "large", needs },
    });
    acknowledgement += LINE_PART_LIMIT + 2;
    expect(await storeParts(valid)).toMatchObject({
      ok: true,
      value: { stale: false },
    });
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "replacement", needs: [] },
    });
  } finally {
    copy.close();
  }
});

test("a host stages a line again after the hub refuses its expired generation", async () => {
  const path = root();
  const copy = hubCopy(path);
  try {
    let acknowledgement = 0;
    const refused: unknown[] = [];
    const accept = async (page: ReportPage) => {
      const answer = await copy.accept(page);
      acknowledgement = answer.acknowledgement;
      refused.push(...(answer.refused ?? []));
      return answer;
    };
    const known = () => ({
      ...lineHello,
      knownIncarnation: true,
      acknowledgement,
    });
    line(path, "short", "one need", 1);
    expect((await reportHostTick(path, lineHello, accept)).ok).toBe(true);

    const needs = line(path, "large", '🎄\n"'.repeat(4_000), 50);
    // The first tick's window closes after one part of the large line.
    let sent = 0;
    const first = await reportHostTick(path, known(), async (page) =>
      sent++ === 0 ? accept(page) : "deferred",
    );
    expect(first.ok).toBe(true);
    expect(sent).toBe(2);

    // The rest arrives after the first part expired: the hub refuses the
    // generation and keeps serving the earlier line.
    copy.advance(LINE_STAGED_MS + 1);
    expect((await reportHostTick(path, known(), accept)).ok).toBe(true);
    expect(refused).toEqual([
      {
        repository: REPO,
        generation: expect.any(Number),
        reason: "incomplete-line",
      },
    ]);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "short" },
    });

    // The host dropped the refused generation, so its next tick stages the
    // same line again under a new one, which the hub publishes.
    expect((await reportHostTick(path, known(), accept)).ok).toBe(true);
    expect(refused).toHaveLength(1);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "large", needs },
    });
  } finally {
    copy.close();
  }
});

test("a report answer's refused lines are read as the host acts on them, malformed entries left out", () => {
  expect(refusedLines(undefined)).toEqual([]);
  expect(
    refusedLines([
      { repository: "Example/Allowed", generation: 4, reason: "line-quota" },
      { repository: "example/allowed", generation: 0 },
      { repository: "example/allowed", generation: 1.5 },
      { repository: 7, generation: 4 },
      null,
    ]),
  ).toEqual([{ repository: "example/allowed", generation: 4 }]);
});

test("an offline upgrade treats line-part support as unknown and stages a newly oversized line", async () => {
  const legacy = new Database(":memory:");
  legacy.run("CREATE TABLE report_state (id INTEGER PRIMARY KEY)");
  legacy.run("CREATE TABLE report_records (kind TEXT NOT NULL)");
  legacy.run("INSERT INTO report_state (id) VALUES (1)");
  // Positive evidence for another capability must not make line-part support
  // look known: there are no line-part rows after reporting only small lines.
  legacy
    .query("INSERT INTO report_records (kind) VALUES (?)")
    .run(DRIVE_POLLS_KIND);
  legacy.run(REPORT_CAPABILITIES_MIGRATION);
  const capabilities = legacy
    .query<{ capabilities: string }, []>(
      "SELECT capabilities FROM report_state WHERE id = 1",
    )
    .get()?.capabilities;
  legacy.close();
  expect(JSON.parse(capabilities ?? "{}")).toEqual({
    [LINE_PART_CAPABILITY]: null,
    [DRIVE_POLLS_CAPABILITY]: true,
  });

  const path = root();
  line(path, "small", "one need", 1);
  await reportHostTick(path, lineHello, collect([]));
  const upgraded = new Database(join(path, "hub-report.sqlite"));
  upgraded
    .query("UPDATE report_state SET capabilities = ? WHERE id = 1")
    .run(capabilities ?? "{}");
  upgraded.close();

  const needs = line(path, "large", '🎄\n"'.repeat(4_000), 50);
  expect(Buffer.byteLength(JSON.stringify(needs))).toBeGreaterThan(
    REPORT_BYTES,
  );
  const offline = await reportHostTick(
    path,
    { offlineRepositories: [REPO] },
    undefined,
  );
  expect(offline.ok ? null : offline.failure).toBeNull();
  const outbox = new Database(join(path, "hub-report.sqlite"), {
    readonly: true,
  });
  try {
    expect(
      outbox
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM report_records WHERE kind = 'line-part'",
        )
        .get()?.count,
    ).toBeGreaterThan(0);
  } finally {
    outbox.close();
  }

  const copy = hubCopy(path);
  try {
    const reconnected = await reportHostTick(
      path,
      { ...lineHello, knownIncarnation: true, acknowledgement: 1 },
      copy.accept,
    );
    expect(reconnected.ok).toBe(true);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "large", needs },
    });
  } finally {
    copy.close();
  }
});

test("a hub explicitly without line-part support is not sent parts", async () => {
  const path = root();
  line(path, "large", '🎄\n"'.repeat(4_000), 50);
  const tick = await reportHostTick(path, hello, async () => null);
  expect(tick.ok ? null : tick.failure.code).toBe("oversized-report-record");
  const outbox = new Database(join(path, "hub-report.sqlite"), {
    readonly: true,
  });
  try {
    expect(
      outbox
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM report_records WHERE kind = 'line-part'",
        )
        .get()?.count,
    ).toBe(0);
  } finally {
    outbox.close();
  }
});

test("finishes a line across ticks and leaves a replayed part superseded", async () => {
  const path = root();
  const copy = hubCopy(path);
  try {
    // At three bytes per character these needs fill more than ten pages.
    const needs = line(path, "first", "界".repeat(400_000), 10);
    const pages: ReportPage[] = [];
    let acknowledgement = 0;
    const accept = async (page: ReportPage) => {
      pages.push(page);
      const answer = await copy.accept(page);
      acknowledgement = answer.acknowledgement;
      return answer;
    };
    expect((await reportHostTick(path, lineHello, accept)).ok).toBe(true);
    expect(pages).toHaveLength(10);
    expect(await copy.read()).toEqual({ ok: true, value: null });

    const next = line(path, "next", "a newer line", 1);
    const resume = () =>
      reportHostTick(
        path,
        { ...lineHello, knownIncarnation: true, acknowledgement },
        accept,
      );
    expect((await resume()).ok).toBe(true);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "first", needs },
    });

    expect((await resume()).ok).toBe(true);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "next", needs: next },
    });
    expect(copy.partCount()).toBe(0);
    const first = pages[0];
    if (!first) throw new Error("the host sent no page");
    await copy.accept(first);
    expect(copy.partCount()).toBe(0);
    expect(await copy.read()).toMatchObject({
      ok: true,
      value: { runId: "next", needs: next },
    });
  } finally {
    copy.close();
  }
});

test("skips an unsplittable record while reporting the other records", async () => {
  const path = root();
  outcome(path, REPO, "too-long", { large: "é".repeat(REPORT_BYTES) });
  outcome(path, REPO, "small", { note: "sent" });
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const pages: ReportPage[] = [];
    const tick = await reportHostTick(path, lineHello, collect(pages));
    expect(tick.ok ? null : tick.failure.code).toBe("oversized-report-record");
    expect(pages.flatMap((page) => page.records).map(({ key }) => key)).toEqual(
      ["small"],
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/example\/allowed.*outcome.*\b\d+ bytes/),
    );
  } finally {
    warn.mockRestore();
  }
});

test("wire-level UTF-8 byte limit splits pages and an invalid acknowledgement is not accepted", async () => {
  const path = root();
  const wide = "é".repeat(300_000);
  outcome(path, REPO, "first", { wide });
  outcome(path, REPO, "second", { wide });
  const invalid = await reportHostTick(path, hello, async () => ({
    acknowledgement: 99,
  }));
  expect(invalid).toEqual({
    ok: false,
    failure: {
      code: "invalid-report-acknowledgement",
      reason: "the hub acknowledged a different report page",
    },
  });
  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, collect(pages));
  expect(pages).toHaveLength(2);
  for (const page of pages) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      REPORT_BYTES,
    );
    expect(page.records).toHaveLength(1);
  }
});

test("projects launch and pickup progress without the wrapper's token or configuration", async () => {
  const path = root();
  const db = stateDb(path);
  const created = isoFromMs(currentMs());
  db.query(`INSERT INTO launches (id, repo, action, item, created_at, record)
    VALUES ('launch', ?, 'pickup', '#12', ?, ?)`).run(
    REPO,
    created,
    JSON.stringify({
      token: "private-launch-token",
      configDir: "/private-directory",
      account: "account-a",
      openedAt: created,
    }),
  );
  db.run("INSERT INTO pickup_claims (launch, item) VALUES ('launch', '#12')");
  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, collect(pages));
  expect(pages.flatMap((page) => page.records.map((row) => row.kind))).toEqual([
    "launch",
    "pickup-progress",
  ]);
  expect(JSON.stringify(pages)).not.toContain("private");
});

test("one tick sends ten pages and resumes after the last page it acknowledged", async () => {
  const path = root();
  const staged = hostReportObservations([REPO]);
  staged.run(() => {
    observeHubPull(
      REPO,
      1,
      Array.from({ length: REPORT_LIMIT * 10 + 1 }, (_, index) => ({
        id: index + 1,
        body: "comment",
      })),
    );
  });
  const first: ReportPage[] = [];
  expect(stageHostReportObservations(path, staged.records).ok).toBe(true);
  await reportHostTick(path, hello, collect(first));
  expect(first).toHaveLength(10);

  const resumed: ReportPage[] = [];
  await reportHostTick(
    path,
    {
      ...hello,
      knownIncarnation: true,
      acknowledgement: first.at(-1)?.records.at(-1)?.revision ?? 0,
    },
    collect(resumed),
  );
  expect(resumed).toHaveLength(1);
  expect(resumed[0]?.records).toHaveLength(1);
});

test("observations captured offline remain available after reopening the local store and are scoped on send", async () => {
  const path = root();
  const staged = hostReportObservations([REPO, "example/private"]);
  staged.run(() => {
    observeHubPull(REPO, 1, [{ id: 8, body: "approved offline observation" }]);
    observeHubPull("example/private", 2, [
      { id: 9, body: "private offline observation" },
    ]);
  });
  expect(stageHostReportObservations(path, staged.records).ok).toBe(true);
  closeDatabase(join(path, "hub-report-observations.sqlite"));

  const pages: ReportPage[] = [];
  expect((await reportHostTick(path, hello, collect(pages))).ok).toBe(true);
  expect(
    pages.flatMap((page) => page.records.map((row) => row.repository)),
  ).toEqual([REPO]);
  expect(JSON.stringify(pages)).toContain("approved offline observation");
  expect(JSON.stringify(pages)).not.toContain("private offline observation");
});

test("a tick that loses the send lock preserves observations and cannot replace the sender's scope or checkpoint", async () => {
  const path = root();
  outcome(path, REPO, "already-sent", { done: true });
  const first: ReportPage[] = [];
  await reportHostTick(path, hello, collect(first));
  const checkpoint = first[0]?.records[0]?.revision ?? 0;
  outcome(path, REPO, "in-flight", { sending: true });

  const downstream: ReportPage[] = [];
  const announced = {
    ...hello,
    knownIncarnation: true,
    acknowledgement: checkpoint,
  };
  await reportHostTick(path, announced, async (page) => {
    const contending = hostReportObservations([REPO, "example/private"]);
    contending.run(() => {
      observeHubPull(REPO, 1, [{ id: 8, body: "contending observation" }]);
      observeHubPull("example/private", 2, [
        { id: 9, body: "private contending observation" },
      ]);
    });
    expect(stageHostReportObservations(path, contending.records).ok).toBe(true);
    const held = await reportHostTick(
      path,
      { ...hello, repositories: ["example/private"] },
      collect(downstream),
    );
    expect(held.ok).toBe(true);
    expect(downstream).toHaveLength(0);

    const outbox = new Database(join(path, "hub-report.sqlite"), {
      readonly: true,
    });
    try {
      expect(
        outbox.query("SELECT acknowledgement, scope FROM report_state").get(),
      ).toEqual({ acknowledgement: checkpoint, scope: JSON.stringify([REPO]) });
    } finally {
      outbox.close();
    }
    return collect(downstream)(page);
  });

  const sent = downstream[0]?.records[0]?.revision ?? 0;
  await reportHostTick(
    path,
    { ...announced, acknowledgement: sent },
    collect(downstream),
  );
  expect(downstream).toHaveLength(2);
  expect(downstream[1]?.records).toHaveLength(1);
  expect(JSON.stringify(downstream[1])).toContain("contending observation");
  expect(JSON.stringify(downstream)).not.toContain(
    "private contending observation",
  );
});

test("receipts keep per-repository detail and omit host-wide channel starts", async () => {
  const path = root();
  const now = Temporal.Now.instant();
  const report = (slug: string) => ({
    ...emptyReport(slug, "no work in this fixture"),
    slug,
    channelStarts: [
      { channel: `private-notice-channel-for-${slug}`, causes: 2 },
    ],
  });
  writeReceipt(
    {
      version: 1,
      runId: newRunId(now),
      startedAt: now.toString(),
      finishedAt: now.toString(),
      completed: true,
      apply: true,
      exitStatus: 0,
      repos: [report(REPO), report("example/private")],
    },
    path,
  );

  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, collect(pages));
  expect(pages[0]?.records).toHaveLength(1);
  expect(pages[0]?.records[0]?.kind).toBe("receipt");
  expect(JSON.stringify(pages)).not.toContain("private");
  expect(JSON.stringify(pages)).not.toContain("channelStarts");
});

test("a receipt amended with its original modification time is read again", async () => {
  const path = root();
  const now = Temporal.Now.instant();
  const report = (reason: string) => ({
    ...emptyReport(REPO, reason),
    slug: REPO,
  });
  const receipt = {
    version: 1 as const,
    runId: newRunId(now),
    startedAt: now.toString(),
    finishedAt: now.toString(),
    completed: true,
    apply: true,
    exitStatus: 0,
    repos: [report("first reading")],
  };
  const file = writeReceipt(receipt, path);
  const old = (currentMs() - 3_600_000) / 1000;
  utimesSync(file, old, old);
  await reportHostTick(path, hello, async () => null);
  amendReceipt({ ...receipt, repos: [report("amended reading")] }, path);
  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, collect(pages));
  expect(JSON.stringify(pages)).toContain("amended reading");
});

test("an enrolled tick trims expired observations even when it sees nothing new", () => {
  const path = root();
  expect(
    stageHostReportObservations(path, [
      {
        repository: REPO,
        kind: "correspondence",
        key: "expired",
        generation: 0,
        body: { body: "old copied comment" },
        observedAt: currentMs() - 31 * 86_400_000,
      },
    ]).ok,
  ).toBe(true);
  expect(stageHostReportObservations(path, []).ok).toBe(true);
  const local = new Database(join(path, "hub-report-observations.sqlite"), {
    readonly: true,
  });
  try {
    expect(local.query("SELECT key FROM report_observations").all()).toEqual(
      [],
    );
  } finally {
    local.close();
  }
});

test("the polls drive passes did not make reach a hub that accepts them, per repository and day", async () => {
  const path = root();
  stateDb(path);
  const now = currentMs();
  const day = isoFromMs(now).slice(0, 10);
  expect(countDrivePollsSaved("Example/Allowed", 3, now, path).ok).toBe(true);
  expect(countDrivePollsSaved(REPO, 2, now, path).ok).toBe(true);
  expect(countDrivePollsSaved("example/private", 9, now, path).ok).toBe(true);
  expect(countDrivePollsSaved(REPO, 0, now, path).ok).toBe(true);

  const older: ReportPage[] = [];
  await reportHostTick(path, hello, collect(older));
  expect(
    older.flatMap((page) => page.records).map((record) => record.kind),
  ).not.toContain("drive-polls-saved");

  const pages: ReportPage[] = [];
  const capable = { ...hello, capabilities: [DRIVE_POLLS_CAPABILITY] };
  await reportHostTick(path, capable, collect(pages));
  const sent = pages
    .flatMap((page) => page.records)
    .filter((record) => record.kind === "drive-polls-saved");
  expect(sent).toEqual([
    {
      repository: REPO,
      kind: "drive-polls-saved",
      key: day,
      generation: 0,
      revision: expect.any(Number),
      body: { day, polls: 5 },
    },
  ]);
  // The hub's reader accepts the page it was sent.
  const page = pages.at(-1);
  expect(page && readReport({ ...page })).not.toBeNull();

  // A later count resends the day's total.
  expect(countDrivePollsSaved(REPO, 4, now + 1, path).ok).toBe(true);
  const later: ReportPage[] = [];
  await reportHostTick(
    path,
    {
      ...capable,
      knownIncarnation: true,
      acknowledgement: sent[0]?.revision ?? 0,
    },
    collect(later),
  );
  expect(
    later
      .flatMap((one) => one.records)
      .filter((record) => record.kind === "drive-polls-saved")
      .map((record) => record.body),
  ).toEqual([{ day, polls: 9 }]);
});

test("a count staged for one hub is not sent to a hub that does not accept it", async () => {
  const path = root();
  outcome(path, REPO, "r", { note: "sent beside the count" });
  expect(countDrivePollsSaved(REPO, 2, currentMs(), path).ok).toBe(true);
  // A hub that accepted the kind, whose answer was lost.
  await reportHostTick(
    path,
    { ...hello, capabilities: [DRIVE_POLLS_CAPABILITY] },
    async () => null,
  );
  const pages: ReportPage[] = [];
  await reportHostTick(path, hello, collect(pages));
  expect(pages).toHaveLength(1);
  expect(
    pages.flatMap((page) => page.records).map((record) => record.kind),
  ).not.toContain("drive-polls-saved");
});
