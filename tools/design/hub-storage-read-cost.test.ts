// Scope: what storing a read of a pull looks at. The cost may not grow with the
// repository's other pulls, nor with the earlier reads of the same pull.
import { expect, test } from "bun:test";
import { type BunSQLiteDatabase, drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { openHubStorage } from "../../packages/hub/src/storage/index.ts";
import { foldReviewRead } from "../../packages/hub/src/storage/measurement/review.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import { keptEvents } from "../../packages/hub/src/storage/source-history.ts";
import { accepted, fixture, onPostgres } from "./hub-storage-fixture.ts";
import {
  approvedBy,
  pull,
  pullRead,
  readCommit,
  readNow,
} from "./hub-storage-read-fixture.ts";

const stale = { ok: false, code: "stale-evidence" } as const;

test("a read of a pull looks at no confirmation older than the newest read", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  for (const at of [1_000, 1_100, 1_200])
    readNow(store, pull, [pullRead()], { sourceUpdatedAtMs: at });
  // Nothing can be read out of these, so a statement that visits one fails.
  // PostgreSQL may sort so short a history instead of seeking its end.
  if (!onPostgres)
    f.db.run(
      "UPDATE event_record SET body='{' WHERE family='trusted-confirmation' AND revision<3",
    );
  expect(
    store.recordTrustedRead(
      readCommit(store.captureSourceTarget(pull), [pullRead()], {
        sourceUpdatedAtMs: 1_199,
      }),
    ),
  ).toEqual(stale);
  readNow(store, pull, [pullRead()], { sourceUpdatedAtMs: 1_200 });
  expect(
    store.sourceItem(pull.partition, pull.target)?.families.comparison,
  ).toMatchObject({ revision: 1_201 });
});

test("a read takes a revision above an observation that came without one", () => {
  using f = fixture();
  using store = openHubStorage(f.config);
  readNow(store, pull, [pullRead()], { sourceUpdatedAtMs: 1_000 });
  expect(
    store.recordSourceObservation({
      kind: "forge",
      trust: "trusted",
      coverage: "complete",
      repositoryId: "repository",
      observation: { ...pullRead().observation, sourceRevision: 5_000 },
    }),
  ).toEqual(accepted);
  // It doesn't hide when the source last answered a read.
  expect(
    store.recordTrustedRead(
      readCommit(store.captureSourceTarget(pull), [pullRead()], {
        sourceUpdatedAtMs: 999,
      }),
    ),
  ).toEqual(stale);
  // Retention removes observations, and then the confirmations alone know it.
  f.db.run("DELETE FROM observation");
  readNow(store, pull, [pullRead()], { sourceUpdatedAtMs: 1_000 });
  expect(
    store.sourceItem(pull.partition, pull.target)?.families.comparison,
  ).toMatchObject({ revision: 5_001 });
  // So does a row under a name that this read does not write.
  f.db
    .query(
      `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
      VALUES(?,'ci','trusted:another',9000,?,1000,'complete','{}')`,
    )
    .run(pull.partition, pull.target);
  readNow(store, pull, [pullRead()], { sourceUpdatedAtMs: 1_000 });
  expect(
    store.sourceItem(pull.partition, pull.target)?.families.comparison,
  ).toMatchObject({ revision: 9_001 });
});

/** Queries that note how SQLite searches for each of them. */
function planned(db: BunSQLiteDatabase) {
  const plans: string[] = [];
  const queries: Queries = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      plans.push(
        ...db
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .map(({ detail }) => detail),
      );
      return db.all<T>(query);
    },
  };
  return { queries, plans };
}

/** What one pull's history reads in a repository of `pulls` pulls, each with two
 * reviews: how SQLite searches, and how many stored rows that search visits. */
function historyRead(pulls: number) {
  using f = fixture();
  openHubStorage(f.config)[Symbol.dispose]();
  const db = drizzle(f.db);
  const source = "forge-history";
  const [event] = approvedBy(["1"]).events;
  db.run(sql`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v+1 FROM n WHERE v<${pulls})
    INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    SELECT ${pull.partition},${source},json_array(json_array('pull',v)||'',id.value),1,
      json_array('pull',v),900,1000,'complete',
      json_set(${canonicalJson({ version: 1, event })},'$.event.eventId',id.value)
    FROM n CROSS JOIN json_each('["first","second"]') AS id`);
  const { queries, plans } = planned(db);
  const kept = keptEvents(queries, pull, source);
  const search = plans.find((line) => line.includes(" observation ")) ?? "";
  const stem = canonicalJson([pull.target]).slice(0, -1);
  const searched: Record<string, SQL> = {
    "p=?": sql`p=${pull.partition}`,
    "source=?": sql`source=${source}`,
    "binding=?": sql`binding=${pull.target}`,
    "event_id>?": sql`event_id>=${`${stem},`}`,
    "event_id<?": sql`event_id<${`${stem}-`}`,
  };
  const terms = /\((.*)\)/.exec(search)?.[1]?.split(" AND ") ?? [];
  const where = terms.map((term) => {
    const bound = searched[term];
    if (!bound) throw new Error(`unexpected search: ${search}`);
    return bound;
  });
  const [visited] = db.all<{ rows: bigint }>(
    sql`SELECT COUNT(*) AS rows FROM observation WHERE ${where.length ? sql.join(where, sql` AND `) : sql`1`}`,
  );
  return { kept: [...kept.keys()], search, visited: Number(visited?.rows) };
}

// PostgreSQL plans by what it knows of the rows, so its plan is not fixed here.
test.skipIf(onPostgres)(
  "a pull's history is read without visiting the other pulls' events",
  () => {
    const few = historyRead(100);
    const many = historyRead(800);
    expect([few.visited, many.visited]).toEqual([2, 2]);
    expect(many.search).toMatch(
      /\(p=\? AND source=\? AND event_id>\? AND event_id<\?\)$/,
    );
    expect(many).toEqual(few);
    expect(many.kept).toEqual(["first", "second"]);
  },
);

test.skipIf(onPostgres)(
  "the review kept last is sought by its name, past the reads of the pull",
  () => {
    using f = fixture();
    using store = openHubStorage(f.config);
    const read = readCommit(store.captureSourceTarget(pull), [pullRead()], {
      reviewThreads: [],
    });
    const { queries, plans } = planned(drizzle(f.db));
    foldReviewRead(queries, read, {});
    foldReviewRead(queries, read, {});
    expect(
      f.db
        .query(
          "SELECT COUNT(*) FROM observation WHERE source='forge-review-page'",
        )
        .values(),
    ).toEqual([[1]]);
    const searches = plans.filter((line) => /^(SEARCH|SCAN) o /.test(line));
    expect(searches.length).toBeGreaterThan(0);
    for (const line of searches)
      expect(line).toMatch(
        /\(p=\? AND source=\? AND event_id(=\?|>\? AND event_id<\?)/,
      );
  },
);
