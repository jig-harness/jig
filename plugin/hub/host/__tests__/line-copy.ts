/**
 * Shared by the host report suites: a dispatcher line of a given size written
 * where the host reads it, and an in-memory hub copy that stores and reads
 * the pages a host reports, its clock movable ahead of the host's.
 */
import { expect } from "bun:test";
import type { LineSnapshot } from "../../../dispatch/lib/dashboard-contract.ts";
import { writeLine } from "../../../dispatch/lib/line-store.ts";
import { currentMs, isoFromMs } from "../../../shared/time.ts";
import { readLineReport, writeReport } from "../../core/host-operations.ts";
import {
  LINE_PART_CAPABILITY,
  LINE_PART_KIND,
  readReport,
  REPORT_BYTES,
} from "../../core/host-wire.ts";
import { hostPartition } from "../../core/partitions.ts";
import { openHubSqlite } from "../../process/sqlite.ts";
import { createStorage } from "../../storage/storage.ts";
import { hostIncarnation, type ReportPage } from "../report.ts";

const REPO = "example/allowed";

export const lineHello = {
  knownIncarnation: false,
  acknowledgement: 0,
  repositories: [REPO],
  capabilities: [LINE_PART_CAPABILITY],
};

export function line(
  path: string,
  runId: string,
  reason: string,
  count: number,
) {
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

export function hubCopy(path: string) {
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
