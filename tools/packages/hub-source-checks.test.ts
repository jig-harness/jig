// Scope: the failed checks of a commit's newest completed run, from the
// observations the Hub keeps for the commit.
import { describe, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm/sql";
import { commitTarget } from "../../packages/hub/src/intake/targets.ts";
import {
  connect,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { failedCommitChecks } from "../../packages/hub/src/storage/source-checks.ts";
import type { HubStorage } from "../../packages/hub/src/storage/index.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import {
  FORGE,
  HEAD,
  openIntakeStorage,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";

const check = (
  name: string,
  status: "failed" | "passed" | "running",
  more: { runId?: string; at?: number; provider?: "custom" } = {},
) => ({
  name,
  status,
  runId: more.runId ?? "1",
  at: more.at ?? CLOCK_MS,
  provider: more.provider ?? ("github-actions" as const),
});

function record(
  storage: HubStorage,
  checks: readonly ReturnType<typeof check>[],
) {
  const captured = storage.captureSourceTarget({
    partition: REPO_PARTITION,
    target: commitTarget(HEAD),
  });
  const decision = storage.recordTrustedRead({
    captured,
    sourceUpdatedAtMs: Math.max(...checks.map(({ at }) => at)),
    coverage: "complete",
    reads: checks.map(({ name, status, runId, at, provider }) => ({
      kind: "ci",
      repositoryId: String(REPO_ID),
      observation: {
        sourceInstanceId: FORGE,
        repo: "example-owner/sample",
        provider,
        runId,
        runAttempt: 1,
        headSha: HEAD,
        checkName: name,
        observedAtMs: at,
        status,
      },
    })),
  });
  if (!decision.ok) throw new TypeError(decision.code);
}

const GATES = { provider: "github-actions", name: "gates" };

describe("the failed checks of a base commit", () => {
  test("both check reads seek to the commit within its repository", () => {
    using open = openIntakeStorage();
    const { db, sqlite } = connect(open.config);
    try {
      record(open.storage, [check("gates", "failed")]);
      const searches: string[] = [];
      const queries: Queries = {
        run: db.run.bind(db),
        all<T>(query: SQL): T[] {
          for (const { detail } of db.all<{ detail: string }>(
            sql`EXPLAIN QUERY PLAN ${query}`,
          )) {
            if (/^(SEARCH|SCAN) observation\b/.test(detail))
              searches.push(detail);
          }
          return db.all<T>(query);
        },
      };
      expect(failedCommitChecks(queries, REPO_PARTITION, HEAD)).toEqual([
        GATES,
      ]);
      expect(searches).toHaveLength(2);
      for (const search of searches)
        expect(search).toMatch(
          /^SEARCH observation .+\(p=\? AND binding=\?\)$/,
        );
    } finally {
      sqlite.close();
    }
  });

  test("a failed check counts, and a green run afterwards clears it", () => {
    using open = openIntakeStorage();
    const connection = connect(open.config);
    try {
      record(open.storage, [check("gates", "failed")]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([GATES]);
      record(open.storage, [check("gates", "passed", { at: CLOCK_MS + 1 })]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([]);
    } finally {
      connection.sqlite.close();
    }
  });

  test("a running run leaves the newest completed one to decide", () => {
    using open = openIntakeStorage();
    const connection = connect(open.config);
    try {
      record(open.storage, [
        check("gates", "failed", { at: CLOCK_MS }),
        check("gates", "running", { runId: "2", at: CLOCK_MS + 1 }),
      ]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([GATES]);
      record(open.storage, [
        check("gates", "passed", { runId: "2", at: CLOCK_MS + 2 }),
      ]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([]);
    } finally {
      connection.sqlite.close();
    }
  });

  test("of two completed runs in one read, the later run decides", () => {
    using open = openIntakeStorage();
    const connection = connect(open.config);
    try {
      record(open.storage, [
        check("gates", "failed", { runId: "9" }),
        check("gates", "passed", { runId: "10" }),
      ]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([]);
      record(open.storage, [
        check("gates", "passed", { runId: "11", at: CLOCK_MS + 1 }),
        check("gates", "failed", { runId: "12", at: CLOCK_MS + 1 }),
      ]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([GATES]);
    } finally {
      connection.sqlite.close();
    }
  });

  test("each failed check keeps the provider that ran it", () => {
    using open = openIntakeStorage();
    const connection = connect(open.config);
    try {
      record(open.storage, [
        check("gates", "failed", { runId: "status-1", provider: "custom" }),
        check("gates", "passed", { runId: "2" }),
      ]);
      expect([
        ...failedCommitChecks(connection.db, REPO_PARTITION, HEAD),
      ]).toEqual([{ provider: "custom", name: "gates" }]);
    } finally {
      connection.sqlite.close();
    }
  });
});
