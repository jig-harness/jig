// What a host did in its last day, from reports as a dispatcher sends them: the
// one that proposes a result says what the run took, and the one that ends the
// attempt only says how it ended.
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { readHostMetrics } from "../../packages/hub/src/storage/measurement/host-metrics.ts";
import {
  ALPHA,
  BETA,
  DAY,
  digest,
  HOUR,
  lineOf,
  type MeasuredHub,
  NOON,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { accepted, databaseAt, onPostgres } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const MINUTE = 60_000;
const dialect = new SQLiteSyncDialect();
type Report = Parameters<MeasuredHub["report"]>[1];

/** Three samples of a host whose four slots were free for half of the time. */
async function reportSlots({ hub }: MeasuredHub) {
  const partition = `host:${runner.hostId}`;
  expect(await hub.addPartition(partition)).toEqual(accepted);
  expect(
    await hub.recordDirectoryGrant({
      subject: runner.hostId,
      revision: 2,
      incarnation: runner.boot,
      enabled: true,
      expiresAtMs: NOON + 100 * DAY,
      scopeDigest: "scope",
      scope: ["target"],
      destinations: ["work", partition],
      actor: "admin",
      recordedAtMs: NOON,
    }),
  ).toEqual(accepted);
  expect((await hub.propagateGrant(runner.hostId)).ok).toBe(true);
  for (const [hostSampleSeq, sampledAtMs, availableSlots] of [
    [1, NOON - HOUR, 4],
    [2, NOON - HOUR / 2, 0],
    [3, NOON, 0],
  ] as const)
    expect(
      await hub.recordHostStatus(
        { ...runner, grantRevision: 2 },
        {
          kind: "host.status",
          v: 1,
          id: `status-${hostSampleSeq}`,
          payload: {
            hostSampleSeq,
            sampledAtMs,
            availableSlots,
            totalSlots: 4,
            activeAttempts: 4 - availableSlots,
            degraded: false,
          },
        },
      ),
    ).toEqual(accepted);
}

/** The Hub's own record of a launch whose agent started and has exited. */
function launched(f: Fixture, workId: string, ranMs: number) {
  using db = databaseAt(f.config.databasePath, { readwrite: true });
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work',?,?,1,?,'launch','{}','digest',?,'settled',?,?)`,
    [
      `launch-${workId}`,
      workId,
      "7".repeat(32),
      NOON,
      JSON.stringify({
        startedAtMs: NOON - ranMs,
        appliedProof: { kind: "launch-exited", exitedAtMs: NOON, exitCode: 1 },
      }),
      NOON - ranMs - 1,
    ],
  );
}

test("a host's last day has what its runs took, also when the last report does not repeat it", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(["owner/repository", "owner/other"]);
  expect(
    await m.report(ALPHA, {
      resultKind: "proposal",
      outcome: "proposed",
      patchDigest: digest("6"),
      runEvidence: undefined,
      usage: usageOf(lineOf()),
      executionMeta: {
        procedure: "implement",
        model: "model-a",
        exitCode: 0,
        durationMs: MINUTE,
      },
    } as object as Report),
  ).toMatchObject({ ok: true });
  for (const [work, outcome] of [
    [ALPHA, "completed"],
    [BETA, "failed"],
  ] as const)
    expect(
      await m.report(work, {
        outcome,
        runEvidence: undefined,
      } as object as Report),
    ).toMatchObject({ ok: true });
  await reportSlots(m);

  const metrics = () => hub.hostMetrics24h(reader, runner.hostId);
  // Nobody knows how long the failed attempt ran, so no median is made up.
  expect(metrics()).toEqual({
    ok: true,
    metrics: {
      completedAttempts: 1,
      failedAttempts: 1,
      abortedAttempts: 0,
      medianAttemptDurationMs: null,
      slotUtilizationPct: 50,
      tokenSummary: { inputTokens: 100, outputTokens: 10 },
    },
  });
  launched(f, BETA.workId, 3 * MINUTE);
  expect(metrics()).toEqual({
    ok: true,
    metrics: {
      completedAttempts: 1,
      failedAttempts: 1,
      abortedAttempts: 0,
      medianAttemptDurationMs: 2 * MINUTE,
      slotUtilizationPct: 50,
      // The failed run reported no tokens. The other one's still count.
      tokenSummary: { inputTokens: 100, outputTokens: 10 },
    },
  });
  const median = () => {
    const read = metrics();
    return read.ok ? read.metrics?.medianAttemptDurationMs : undefined;
  };
  using db = databaseAt(f.config.databasePath, { readwrite: true });
  // A later launch whose exit nobody proved hides no earlier one.
  db.run(
    `INSERT INTO effect (p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,
      expires_ms,status,evidence,consumed_ms) SELECT p,'launch-later',work_id,attempt_no,?,effect_kind,target_body,digest,
      expires_ms,status,'{}',consumed_ms+1 FROM effect WHERE reservation=?`,
    ["8".repeat(32), `launch-${BETA.workId}`],
  );
  expect(median()).toBe(2 * MINUTE);
  // Another run of the attempt shares the event of its last report.
  db.run(
    `INSERT INTO observation (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,work_id,attempt_no,
      generation,host_id,run_id,parent_id,external_actor_id,principal_id,details,boundary)
      SELECT p,source,event_id,revision+1,binding,occurred_ms,observed_ms,coverage,
      work_id,attempt_no,generation,host_id,'another-run',parent_id,external_actor_id,principal_id,
      json_object('resultKind','proposal','execution',json_object('durationMs',?)),boundary
      FROM observation WHERE work_id=? AND json_extract(details,'$.resultKind')='terminal'`,
    [5 * MINUTE, BETA.workId],
  );
  expect(median()).toBe(3 * MINUTE);

  // The rest is about SQLite's own query plan.
  if (onPostgres) return;
  using stored = databaseAt(f.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const queries = drizzle(stored);
  const plans: string[] = [];
  const planned: Queries = {
    run: queries.run.bind(queries),
    all<T>(query: SQL): T[] {
      if (dialect.sqlToQuery(query).sql.includes("o.run_id IS NOT"))
        plans.push(
          ...queries
            .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
            .map(({ detail }) => detail)
            .filter((line) => /^(SEARCH|SCAN) o\b/.test(line)),
        );
      return queries.all<T>(query);
    },
  };
  expect(readHostMetrics(planned, reader, runner.hostId, NOON)).toEqual(
    metrics(),
  );
  // The other reports of an attempt are found by the attempt, not by time.
  expect(plans).toHaveLength(2);
  for (const line of plans)
    expect(line).toContain("work_id=? AND attempt_no=?");
});
