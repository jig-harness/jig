import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeStateDb,
  stateDb,
  statePath,
} from "../../../dispatch/lib/state.ts";
import { closeDatabase } from "../../../shared/records/db.ts";
import { isoFromMs, currentMs } from "../../../shared/time.ts";
import { REPORT_BYTES, REPORT_LIMIT } from "../../core/host-wire.ts";
import {
  hostIncarnation,
  hostReportObservations,
  observeHubPull,
  type ReportPage,
  reportHostTick,
} from "../report.ts";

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
  await reportHostTick(path, hello, collect(first), shown.records);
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
  const next: ReportPage[] = [];
  await reportHostTick(
    path,
    {
      ...hello,
      knownIncarnation: true,
      acknowledgement: records.at(-1)?.revision ?? 0,
    },
    collect(next),
    changed.records,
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
  await reportHostTick(path, hello, collect(first), staged.records);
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
