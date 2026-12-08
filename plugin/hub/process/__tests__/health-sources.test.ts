/**
 * What `health` gathers beyond its metric windows: each budget window as
 * the budget governor counts it now (full once its reset has passed, a
 * refilling window refilled since its reading), and a walk whose stored
 * progress does not parse named among the failures with its reason.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetWindow } from "../../../shared/outbound/budget-governor.ts";
import { sql } from "../../../shared/vendor/drizzle.mjs";
import { DIRECTORY_PARTITION } from "../../core/partitions.ts";
import {
  budgetShares,
  NO_SOURCES,
  readHealthSources,
} from "../health-sources.ts";
import { openHubSqlite } from "../sqlite.ts";

const NOW = 1_800_000_000_000;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function record(requests: BudgetWindow) {
  return {
    requests,
    complexity: { limit: null, remaining: null, resetAt: null },
    limitedUntil: null,
    why: null,
    observedAt: NOW - 30_000,
  };
}

const share = (requests: BudgetWindow) =>
  budgetShares(
    {
      balances: [
        { key: "github:app", system: "github", record: record(requests) },
      ],
    },
    NOW,
  )[0]?.remaining;

test("a budget window whose reset has passed is full again", () => {
  expect(share({ limit: 5_000, remaining: 100, resetAt: NOW - 1 })).toBe(5_000);
  expect(share({ limit: 5_000, remaining: 100, resetAt: NOW + 60_000 })).toBe(
    100,
  );
});

test("a window that refills continuously holds what refilled since its reading", () => {
  expect(
    share({
      limit: 1_000,
      remaining: 0,
      resetAt: NOW + 30_000,
      refillMs: 60_000,
      readAt: NOW - 30_000,
    }),
  ).toBe(500);
});

test("a walk whose progress does not parse is a failure with its reason, keeping its last reading", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-sources-"));
  const opened = openHubSqlite(join(dir, "hub.sqlite"));
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  cleanups.push(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  sqlite.db.run(
    sql`insert into job_leases (partition, job, holder, lease_until, progress, started_at, finished_at, updated_at)
      values (${DIRECTORY_PARTITION}, 'world:sweep', null, null, '{not json', ${NOW}, null, ${NOW})`,
  );
  const kept = {
    ...NO_SOURCES,
    walks: [{ job: "world:sweep", cadenceMs: 3_600_000, dueAt: NOW - 1 }],
  };
  const read = readHealthSources(
    {
      sqlite,
      ledger: join(dir, "outbound.sqlite"),
      baseline: {},
      walks: [{ job: "world:sweep", cadenceMs: 3_600_000 }],
    },
    kept,
    NOW,
  );
  expect(read.failures).toEqual([
    {
      part: "walks",
      reason: expect.stringContaining(
        "the progress of world:sweep does not parse",
      ),
    },
  ]);
  expect(read.sources.walks).toEqual(kept.walks);
});

test("a walk whose progress parses but names no due time is a failure, keeping its last reading", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-sources-"));
  const opened = openHubSqlite(join(dir, "hub.sqlite"));
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  cleanups.push(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  sqlite.db.run(
    sql`insert into job_leases (partition, job, holder, lease_until, progress, started_at, finished_at, updated_at)
      values (${DIRECTORY_PARTITION}, 'world:sweep', null, null, '{"phase":"idle"}', ${NOW}, null, ${NOW})`,
  );
  const kept = {
    ...NO_SOURCES,
    walks: [{ job: "world:sweep", cadenceMs: 3_600_000, dueAt: NOW - 1 }],
  };
  const read = readHealthSources(
    {
      sqlite,
      ledger: join(dir, "outbound.sqlite"),
      baseline: {},
      walks: [{ job: "world:sweep", cadenceMs: 3_600_000 }],
    },
    kept,
    NOW,
  );
  expect(read.failures).toEqual([
    {
      part: "walks",
      reason: expect.stringContaining(
        "the progress of world:sweep names no due time",
      ),
    },
  ]);
  expect(read.sources.walks).toEqual(kept.walks);
});
