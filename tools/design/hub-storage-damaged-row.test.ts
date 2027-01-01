// Scope: an item whose own row holds a value that can't be read, on each engine:
// each column of the table once, what somebody may not see, and what a filter
// may still say of a damaged item.
import { expect, test } from "bun:test";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type {
  HubRecoveryOptions,
  RecoveredHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import {
  access,
  damage,
  escalate,
  everyone,
  HIDDEN,
  idOf,
  launch,
  NOW,
  offer,
  presence,
  pullOf,
  reads,
  SEEN,
  seed,
  seedAll,
  seedPull,
  UNREADABLE,
} from "./hub-damaged-work-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

type Fixture = ReturnType<typeof recoveryFixture>;
type ReadViewer = RecoveredHubStorage["readViewer"];
type Found = Parameters<NonNullable<HubRecoveryOptions["onUnreadableWork"]>>[0];
type Row = Awaited<
  ReturnType<ReturnType<typeof reads>["list"]>
>["items"][number];
type Filter = NonNullable<
  NonNullable<Parameters<ReturnType<typeof reads>["list"]>[0]>["filter"]
>;

const onPostgres = process.env.JIG_HUB_STORAGE_TEST_ENGINE === "postgres";
const TRACKER = "tracker:github.com";
const FORGE = `repo:["github.com","${SEEN.repositoryId}"]`;
const says = ({ reason }: Row) => reason?.includes(UNREADABLE) ?? false;
const ids = (rows: readonly Row[]) => rows.map(({ workId }) => workId);
const marked = (rows: readonly Row[]) => ids(rows.filter(says)).sort();

/** What an item is without a column: `gone` where nobody can tell what it is or
 * who may see it, or the fact that its row leaves out, if a row has it. */
const COLUMNS: Readonly<Record<string, "gone" | { readonly fact?: string }>> = {
  p: "gone",
  item: "gone",
  repo: "gone",
  source_kind: "gone",
  source_state: {},
  issue_key: { fact: "issueKey" },
  pr_number: { fact: "prNumber" },
  family_revision: {},
  evidence_rev: {},
  title: { fact: "title" },
  workflow: { fact: "workflowState" },
  closed_ms: {},
  priority: { fact: "priority" },
  epic_id: { fact: "epicId" },
  parent_id: {},
  assignee: { fact: "assignee" },
  author: { fact: "author" },
  draft: { fact: "isDraft" },
  comments: { fact: "commentCount" },
  unresolved: { fact: "unresolvedThreadCount" },
  mergeable_state: { fact: "mergeableState" },
  ci_status: { fact: "ciStatus" },
  additions: { fact: "additions" },
  deletions: { fact: "deletions" },
  changed_files: { fact: "changedFiles" },
  head_sha: {},
  base_sha: {},
  presence: {},
  readiness_expires: {},
  approval_base_ref: {},
  approval_rev: {},
  approval_observed_ms: {},
  approval_expires: {},
  approval_coverage: {},
  forge_decision: {},
  assignee_id: { fact: "assigneeId" },
};
const FACTS = Object.values(COLUMNS).flatMap((is) =>
  is !== "gone" && is.fact ? [is.fact] : [],
);
const DOCUMENTS = ["family_revision", "presence"];

const tableColumns = ({ db }: Fixture) =>
  db
    .query<{ name: string; type: string }, []>(
      onPostgres
        ? `SELECT column_name AS name,data_type AS type FROM information_schema.columns
            WHERE table_name='source_item' AND table_schema=current_schema()`
        : "SELECT name,type FROM pragma_table_info('source_item')",
    )
    .all();

/** Let the table hold what its own checks would refuse, as damage does. */
function withoutChecks({ db }: Fixture) {
  if (!onPostgres) {
    db.exec("PRAGMA ignore_check_constraints=ON");
    return;
  }
  const checks = db
    .query<{ name: string }, []>(
      "SELECT conname AS name FROM pg_constraint WHERE conrelid='source_item'::regclass AND contype='c'",
    )
    .all();
  for (const { name } of checks)
    db.exec(`ALTER TABLE source_item DROP CONSTRAINT "${name}"`);
}

const keyOf = (id: string) =>
  id.startsWith("pull:")
    ? [FORGE, `["pull",${id.split(":").at(-1)}]`]
    : [TRACKER, JSON.stringify(id.split(":").slice(2))];

/** A value in each column that a row can show. */
function fill({ db }: Fixture) {
  const field = (names: readonly string[]) =>
    JSON.stringify(Object.fromEntries(names.map((name) => [name, "value"])));
  db.query(
    `UPDATE source_item SET workflow='in-progress',epic_id='E-1',parent_id='P-1',assignee='alice',
      assignee_id='u-1',comments=3,presence=? WHERE p=? AND item=?`,
  ).run(
    field(["priority", "epicId", "parentIssueId", "assignee", "assigneeId"]),
    ...(keyOf(idOf(5)) as [string, string]),
  );
  const family = { revision: 1, trust: "trusted", coverage: "complete" };
  db.query(
    `UPDATE source_item SET author='alice',draft=0,comments=3,unresolved=2,mergeable_state='clean',
      ci_status='success',additions=11,deletions=12,changed_files=13,head_sha=?,base_sha=?,
      readiness_expires=?,approval_base_ref='main',approval_rev=1,approval_observed_ms=?,
      approval_expires=?,approval_coverage='complete',forge_decision='approved',
      family_revision=?,presence=? WHERE p=? AND item=?`,
  ).run(
    "a".repeat(40),
    "b".repeat(40),
    NOW + 60_000,
    NOW - 1,
    NOW + 60_000,
    JSON.stringify({ approvalEvidence: family, comparison: family }),
    field(["author", "isDraft", "commentCount"]),
    ...(keyOf(pullOf(73)) as [string, string]),
  );
}

/** A reader that says of each read which items the log is told of, not only of
 * the first one in an hour, and how often the Hub has read. */
function watched(hub: RecoveredHubStorage) {
  const told = new Map<string, Found>();
  const seen = { told, count: 0 };
  const readViewer: ReadViewer = (at, run, ...more) => {
    seen.count++;
    return hub.readViewer(
      at,
      async (view, turn) => {
        const answer = await run(view, turn);
        for (const [id, one] of view.damaged ?? []) told.set(id, one);
        return answer;
      },
      ...more,
    );
  };
  return { seen, readViewer };
}

/** Every read that shows items together. */
async function together(hub: RecoveredHubStorage, readViewer?: ReadViewer) {
  const { list, page } = reads(hub, readViewer);
  return {
    list: (await list(everyone)).items,
    byUpdate: (await list()).items,
    page: (await page()).items,
    active: (await page(true)).items,
  };
}

test("each column of the table is known here", () => {
  using f = recoveryFixture();
  expect(
    tableColumns(f)
      .map(({ name }) => name)
      .sort(),
  ).toEqual(Object.keys(COLUMNS).sort());
});

const PER_TEST = 6;
const names = Object.keys(COLUMNS);
for (let start = 0; start < names.length; start += PER_TEST) {
  const some = names.slice(start, start + PER_TEST);
  test(`a wrong value in one column takes no other item away: ${some.join(", ")}`, async () => {
    using f = recoveryFixture();
    seedAll(f);
    fill(f);
    const types = new Map(tableColumns(f).map((c) => [c.name, c.type]));
    using hub = await open(f, { now: () => NOW });
    withoutChecks(f);
    const { seen, readViewer } = watched(hub);
    const { "work.show": show } = createRecoveredWorkProjection({
      storage: hub,
      repositories: [SEEN],
      now: () => NOW,
    });
    const before = await together(hub);
    const detail = () => show({ workId: idOf(6) }, { access } as never);
    const beside = detail();
    expect(marked(before.page)).toEqual([]);
    for (const column of some)
      for (const id of [idOf(5), pullOf(73)]) {
        seen.told.clear();
        const isText = types.get(column)?.toUpperCase() === "TEXT";
        const isDocument = DOCUMENTS.includes(column);
        // A text column of PostgreSQL holds nothing that can't be decoded, but
        // the kind is one of two words.
        const isWord = column === "source_kind";
        const isWrong = !isText || isDocument || isWord || !onPostgres;
        const wrong = isDocument
          ? "'{marked'"
          : !isText
            ? "-1"
            : onPostgres
              ? "'marked'"
              : "x'ff'";
        const [p, item] = keyOf(id) as [string, string];
        const where = (key: readonly [string, string]) =>
          `WHERE p=${key[0]} AND item=${key[1]}`;
        const key = [`'${p}'`, `'${item}'`] as const;
        const old = f.db
          .query<{ was: string | bigint | null }, []>(
            `SELECT ${column} AS was FROM source_item ${where(key)}`,
          )
          .get();
        f.db.exec(`UPDATE source_item SET ${column}=${wrong} ${where(key)}`);
        const found = await together(hub, readViewer);
        const is = COLUMNS[column];
        // A pull request is judged at no other revision than its own.
        const isGone =
          is === "gone" || (column === "evidence_rev" && id === pullOf(73));
        for (const [read, was] of Object.entries(before)) {
          const rows = found[read as keyof typeof found];
          const rest = (all: readonly Row[]) =>
            all.filter(({ workId }) => workId !== id);
          expect([column, id, read, rest(rows)]).toEqual([
            column,
            id,
            read,
            rest(was),
          ]);
          const row = rows.find(({ workId }) => workId === id);
          const healthy = was.find(({ workId }) => workId === id);
          if (isGone && isWrong)
            expect([column, row]).toEqual([column, undefined]);
          if (isGone || !isWrong || !healthy) continue;
          expect([column, id, read, row && says(row)]).toEqual([
            column,
            id,
            read,
            true,
          ]);
          if (!row) continue;
          const fact = is?.fact;
          for (const name of FACTS) {
            const seen = (one: Row) => one[name as keyof Row];
            if (name === fact)
              expect([name, seen(row)]).toEqual([name, undefined]);
            // The healthy row says of the checks what the Hub has judged.
            else if (name !== "ciStatus" && column !== "presence")
              expect([column, name, seen(row)]).toEqual([
                column,
                name,
                seen(healthy),
              ]);
          }
          expect(row).toMatchObject({ state: "checking", checking: true });
          for (const claim of ["mergeReadiness", "hostId", "blockedBy"])
            expect(row).not.toHaveProperty(claim);
          if (column === "evidence_rev") expect(row.evidenceRevision).toBe(1);
        }
        const isNamed = isWrong && !["p", "item", "repo"].includes(column);
        expect([column, [...seen.told.keys()]]).toEqual([
          column,
          isNamed ? [id] : [],
        ]);
        expect(detail()).toEqual(beside);
        f.db
          .query(
            `UPDATE source_item SET ${column}=? ${where([
              column === "p" ? wrong : key[0],
              column === "item" ? wrong : key[1],
            ])}`,
          )
          .run(old?.was ?? null);
      }
  });
}

test("a damaged link or facet marks the item that has it, and no other", async () => {
  using f = recoveryFixture();
  seedAll(f);
  const [, five] = keyOf(idOf(5)) as [string, string];
  const [, six] = keyOf(idOf(6)) as [string, string];
  f.db
    .query("INSERT INTO item_edge VALUES (?,?,'blocked-by',?,?,?,'1')")
    .run(TRACKER, five, TRACKER, six, '["tracker","1001","links"]');
  f.db
    .query("INSERT INTO item_facet VALUES (?,?,'epic-work-retry',?)")
    .run(TRACKER, five, String(NOW));
  using hub = await open(f, { now: () => NOW });
  const { seen, readViewer } = watched(hub);
  const before = await together(hub);
  expect(marked(before.page)).toEqual([]);
  for (const [table, column, wrong] of [
    ["item_edge", "relation", "marked"],
    ["item_edge", "assertion_source", "{marked"],
    ["item_edge", "source_rev", "marked"],
    ["item_facet", "value_text", "marked"],
  ] as const) {
    const old = f.db
      .query<{ was: string }, [string]>(
        `SELECT ${column} AS was FROM ${table} WHERE item=?`,
      )
      .get(five);
    const put = f.db.query(`UPDATE ${table} SET ${column}=? WHERE item=?`);
    put.run(wrong, five);
    seen.told.clear();
    const found = await together(hub, readViewer);
    for (const [read, was] of Object.entries(before)) {
      const rows = found[read as keyof typeof found];
      expect([column, read, ids(rows).sort()]).toEqual([
        column,
        read,
        ids(was).sort(),
      ]);
      expect([column, read, marked(rows)]).toEqual([column, read, [idOf(5)]]);
      const rest = (all: readonly Row[]) =>
        all.filter(({ workId }) => workId !== idOf(5));
      expect(rest(rows)).toEqual(rest(was));
    }
    expect([...seen.told.keys()]).toEqual([idOf(5)]);
    put.run(String(old?.was), five);
  }
});

test("damage of what somebody may not see changes nothing for them", async () => {
  using f = recoveryFixture();
  seedAll(f);
  seed(f, [21, 22, 23], HIDDEN);
  // What they may see is linked to it both ways that a link is stored.
  const link = f.db.query("INSERT INTO item_edge VALUES (?,?,?,?,?,?,?)");
  for (const [from, relation, to] of [
    [1, "blocked-by", 21],
    [6, "links", 22],
  ] as const)
    link.run(
      TRACKER,
      JSON.stringify([SEEN.repositoryId, String(from)]),
      relation,
      TRACKER,
      JSON.stringify([HIDDEN.repositoryId, String(to)]),
      '["tracker","1001","links"]',
      "1",
    );
  seedPull(f, 74, idOf(23, HIDDEN));
  using hub = await open(f, { now: () => NOW });
  const { seen, readViewer } = watched(hub);
  const { "work.show": show } = createRecoveredWorkProjection({
    storage: hub,
    repositories: [SEEN, HIDDEN],
    now: () => NOW,
  });
  const look = async () => {
    seen.count = 0;
    seen.told.clear();
    const rows = await together(hub, readViewer);
    const shown = [idOf(1), idOf(6), pullOf(74)].map((workId) =>
      show({ workId }, { access } as never),
    );
    return { rows, shown, count: seen.count, told: [...seen.told.keys()] };
  };
  const revision = (id: string, value: number) =>
    f.db.exec(
      `UPDATE source_item SET evidence_rev=${value} WHERE item='${JSON.stringify(id.split(":").slice(2))}'`,
    );
  // Beside a damaged item of their own the Hub reads a second time.
  for (const own of [false, true]) {
    if (own) damage(f, idOf(5), launch("evidence", 2));
    const before = await look();
    expect(before.told).toEqual(own ? [idOf(5)] : []);
    for (const id of [21, 22, 23].map((n) => idOf(n, HIDDEN))) {
      const was = damage(f, id, presence, "{marked");
      expect(await look()).toEqual(before);
      damage(f, id, presence, was);
      revision(id, -1);
      expect(await look()).toEqual(before);
      revision(id, 1);
    }
  }
});

test("a hidden offer that can't be read ends no read, however the engine joins", async () => {
  using f = recoveryFixture();
  seedAll(f);
  seed(f, [21, 22], HIDDEN);
  if (onPostgres) {
    // Small tables and old figures about them make the server read every offer.
    const [own] = f.db
      .query<{ name: string }, []>("SELECT current_database()::text AS name")
      .all();
    for (const way of ["indexscan", "indexonlyscan", "bitmapscan", "nestloop"])
      f.db.exec(`ALTER DATABASE "${own?.name}" SET enable_${way}=off`);
  }
  using hub = await open(f, { now: () => NOW });
  const { seen, readViewer } = watched(hub);
  const look = async () => ({
    rows: await together(hub, readViewer),
    told: [...seen.told.keys()],
  });
  const before = await look();
  for (const id of [idOf(21, HIDDEN), idOf(22, HIDDEN)]) {
    damage(f, id, offer);
    expect(await look()).toEqual(before);
  }
  expect(before.told).toEqual([]);
});

for (const hidden of [false, true])
  test(`a launch with an unknown outcome that can't be read marks no other item${hidden ? ", nor does a hidden one" : ""}`, async () => {
    using f = recoveryFixture();
    seed(f, hidden ? [8, 9] : [1, 8, 9]);
    if (hidden) seed(f, [21], HIDDEN);
    const id = hidden ? idOf(21, HIDDEN) : idOf(1);
    escalate(f, id);
    using hub = await open(f, { now: () => NOW });
    // The launch began before the end of the last quarantine, so its evidence
    // decides on each engine whether that one is over.
    f.db.exec(`UPDATE instance_root SET quarantine_until=${NOW - 1}`);
    const { seen, readViewer } = watched(hub);
    const before = await together(hub, readViewer);
    damage(f, id, launch("evidence", 2));
    const after = await together(hub, readViewer);
    const own = hidden ? [] : [id];
    expect([...seen.told.keys()]).toEqual(own);
    for (const [name, rows] of Object.entries(after)) {
      expect([name, marked(rows)]).toEqual([name, own]);
      const others = (all: readonly Row[]) =>
        all.filter(({ workId }) => workId !== id);
      expect([name, others(rows)]).toEqual([
        name,
        others(before[name as keyof typeof before]),
      ]);
    }
  });

test("a filter on a fact that can be read still applies to a damaged item", async () => {
  using f = recoveryFixture();
  seedAll(f);
  fill(f);
  f.db.exec(
    "UPDATE source_item SET author='bob' WHERE item='[\"1001\",\"6\"]'",
  );
  using hub = await open(f, { now: () => NOW });
  const { list } = reads(hub);
  const fits = async (filter: Filter, id: string) =>
    ids((await list({ filter })).items).includes(id);
  const issue = idOf(5);
  const pull = pullOf(73);
  const kept: readonly (readonly [Filter, string, boolean])[] = [
    [{ assignees: ["alice"] }, issue, true],
    [{ assignees: ["bob"] }, issue, false],
    [{ authors: ["alice"] }, pull, true],
    [{ authors: ["bob"] }, pull, false],
    [{ workflowStates: ["in-progress"] }, issue, true],
    [{ workflowStates: ["done"] }, issue, false],
    [{ isDraft: false }, pull, true],
    [{ isDraft: true }, pull, false],
    [{ query: "Item 5" }, issue, true],
    [{ query: "Item 6" }, issue, false],
    [{ pullRefs: [{ prNumber: 73 }] }, pull, true],
    [{ pullRefs: [{ prNumber: 71 }] }, pull, false],
    [{ issueLabels: { any: ["never"] } }, issue, false],
    [{ updatedAfterMs: NOW + 1 }, issue, false],
  ];
  const judge = async () => {
    for (const [filter, id, isIn] of kept)
      expect([filter, id, await fits(filter, id)]).toEqual([filter, id, isIn]);
  };
  await judge();
  damage(f, issue, launch("evidence", 2));
  f.db.exec("UPDATE source_item SET comments=-1 WHERE item='[\"pull\",73]'");
  expect(marked((await list()).items)).toEqual([issue, pull].sort());
  await judge();
  // What nobody can tell keeps it in sight, but never as ready, free or done.
  for (const [filter, isIn] of [
    [{ driveStates: ["ready"] }, false],
    [{ driveStates: ["driving"] }, true],
    [{ mergeReadiness: ["ready"] }, false],
    [{ mergeReadiness: ["checking"] }, true],
    [{ blockerKinds: ["hold"] }, true],
    [{ unclaimedOnly: true }, false],
    [{ unclaimedOnly: false }, true],
  ] as const satisfies readonly (readonly [Filter, boolean])[])
    for (const id of [issue, pull])
      expect([filter, id, await fits(filter, id)]).toEqual([filter, id, isIn]);
  // A closing time that is none doesn't close it.
  f.db.exec(`UPDATE source_item SET closed_ms=-1 WHERE item='["1001","4"]'`);
  const timeless = (await list(everyone)).items.find(
    ({ workId }) => workId === idOf(4),
  );
  expect(timeless).toMatchObject({ state: "checking", checking: true });
  expect(await fits({ closedAfterMs: 0 }, idOf(4))).toBe(false);
});
