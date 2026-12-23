// Scope: tracker assignee ids that an older release left behind at the
// assignee revision its trusted observation already replaced.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { repairTrackerAssignees } from "../tracker-assignees.ts";

const ITEM = '["team","1"]';

function store() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE source_item (
      p TEXT, item TEXT, source_kind TEXT, family_revision TEXT,
      assignee TEXT, assignee_id TEXT);
    CREATE TABLE observation (
      p TEXT, source TEXT, event_id TEXT, revision INTEGER,
      binding TEXT, details TEXT);`);
  return { db, queries: drizzle(db) };
}

function item(
  db: Database,
  {
    partition = "tracker:linear",
    assignee,
    assigneeId,
    revision = 2,
  }: {
    partition?: string;
    assignee: string | null;
    assigneeId: string | null;
    revision?: number;
  },
) {
  db.run("INSERT INTO source_item VALUES (?,?, 'issue', ?, ?, ?)", [
    partition,
    ITEM,
    JSON.stringify({ assignee: { revision, trust: "trusted" } }),
    assignee,
    assigneeId,
  ]);
  db.run("INSERT INTO observation VALUES (?, 'tracker', ?, ?, ?, ?)", [
    partition,
    `trusted:${ITEM}`,
    revision,
    ITEM,
    JSON.stringify({
      version: 1,
      observation: { assignee, assigneeId },
    }),
  ]);
}

function idOf(db: Database): string | null {
  return (
    db
      .query<{ assignee_id: string | null }, []>(
        "SELECT assignee_id FROM source_item",
      )
      .get()?.assignee_id ?? null
  );
}

const changes = (db: Database) =>
  db.query<{ count: number }, []>("SELECT total_changes() AS count").get()
    ?.count;

test("a stale tracker id takes the trusted observation's id", () => {
  const { db, queries } = store();
  item(db, { assignee: "Bob", assigneeId: "alice-id" });
  db.run("UPDATE observation SET details=? WHERE revision=2", [
    JSON.stringify({
      version: 1,
      observation: { assignee: "Bob", assigneeId: "bob-id" },
    }),
  ]);

  expect(repairTrackerAssignees(queries)).toBe(true);
  expect(idOf(db)).toBe("bob-id");
});

test("a removed assignee clears the stale tracker id", () => {
  for (const observation of [
    { assignee: null, assigneeId: null },
    { assignee: null },
  ]) {
    const { db, queries } = store();
    item(db, { assignee: null, assigneeId: "alice-id" });
    db.run("UPDATE observation SET details=? WHERE revision=2", [
      JSON.stringify({ version: 1, observation }),
    ]);

    expect(repairTrackerAssignees(queries)).toBe(true);
    expect(idOf(db)).toBeNull();
  }
});

test("consistent rows, NULL ids, GitHub items and other revisions are not written", () => {
  const { db, queries } = store();
  item(db, { assignee: "Alice", assigneeId: "alice-id" });
  db.run(
    "INSERT INTO source_item VALUES ('tracker:linear', '[\"team\",\"2\"]', 'issue', ?, 'Bob', NULL)",
    [JSON.stringify({ assignee: { revision: 2, trust: "trusted" } })],
  );
  db.run(
    "INSERT INTO observation VALUES ('tracker:linear', 'tracker', ?, 2, '[\"team\",\"2\"]', ?)",
    [
      'trusted:["team","2"]',
      JSON.stringify({
        version: 1,
        observation: { assignee: "Bob", assigneeId: "bob-id" },
      }),
    ],
  );
  item(db, {
    partition: "tracker:github.com",
    assignee: "alice",
    assigneeId: null,
  });
  db.run("UPDATE observation SET details=? WHERE p='tracker:github.com'", [
    JSON.stringify({ version: 1, observation: { assignee: "alice" } }),
  ]);
  db.run(
    "INSERT INTO source_item VALUES ('tracker:linear', '[\"team\",\"3\"]', 'issue', ?, 'Bob', 'alice-id')",
    [JSON.stringify({ assignee: { revision: 3, trust: "trusted" } })],
  );
  db.run(
    "INSERT INTO observation VALUES ('tracker:linear', 'tracker', ?, 2, '[\"team\",\"3\"]', ?)",
    [
      'trusted:["team","3"]',
      JSON.stringify({
        version: 1,
        observation: { assignee: "Bob", assigneeId: "bob-id" },
      }),
    ],
  );
  const before = changes(db);

  expect(repairTrackerAssignees(queries)).toBe(false);
  expect(changes(db)).toBe(before);
  expect(
    db
      .query<{ p: string; item: string; assignee_id: string | null }, []>(
        "SELECT p, item, assignee_id FROM source_item ORDER BY p, item",
      )
      .all(),
  ).toEqual([
    { p: "tracker:github.com", item: ITEM, assignee_id: null },
    { p: "tracker:linear", item: ITEM, assignee_id: "alice-id" },
    { p: "tracker:linear", item: '["team","2"]', assignee_id: null },
    { p: "tracker:linear", item: '["team","3"]', assignee_id: "alice-id" },
  ]);
});
