// Scope: tracker assignee ids that an older release left behind, and how a Hub
// settles them when it opens, also when it is later restored from a backup.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
  sourceItemOf,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { trimEvidence } from "../../packages/hub/src/storage/measurement/retention.ts";
import { DAY_MS } from "../../packages/hub/src/storage/measurement/periods.ts";
import { provision } from "../../packages/hub/src/storage/program.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { FORGE, openWork, storeWork, WIDGETS } from "./hub-work-fixture.ts";

const LINEAR = "linear";
const PARTITION = trackerPartition(LINEAR);
const ALICE = { assignee: "Alice", assigneeId: "alice-id" };
const BOB = { assignee: "Bob", assigneeId: "bob-id" };

type Facts = Partial<Record<"assignee" | "assigneeId", string | null>>;

const linearAt = (number: number) => `issue:${LINEAR}:team:${number}`;

function itemOf(workId: string) {
  const ref = sourceItemOf(workId);
  if (!ref) throw new Error(`not a tracker item: ${workId}`);
  return ref;
}

async function openLinear(scratch: Scratch) {
  const hub = await openWork(scratch);
  expect(await hub.hub.addPartition(PARTITION)).toEqual({
    ok: true,
    changed: true,
  });
  return hub;
}

/** A complete trusted read of a queued issue that states these facts. */
async function read(hub: TestHub, workId: string, atMs: number, facts: Facts) {
  const { partition, item } = itemOf(workId);
  const [, sourceInstanceId = "", namespace = "", itemId = ""] =
    workId.split(":");
  expect(
    await hub.hub.recordTrustedRead({
      captured: hub.hub.captureSourceTarget({ partition, target: item }),
      sourceUpdatedAtMs: atMs,
      coverage: "complete",
      reads: [
        {
          kind: "tracker",
          verifiedRepositoryId: WIDGETS.repositoryId,
          observation: {
            sourceInstanceId,
            namespace,
            itemId,
            observedAtMs: atMs,
            state: "open",
            title: `Issue ${itemId}`,
            workflowState: "queued",
            ...facts,
          },
        },
      ],
      links: [],
    }),
  ).toEqual({ ok: true, changed: true });
}

function stored(hub: TestHub, workId: string) {
  const { partition, item } = itemOf(workId);
  using db = new Database(hub.config.databasePath, { readonly: true });
  const row = db
    .query<{ id: string | null; families: string }, [string, string]>(
      "SELECT assignee_id AS id,family_revision AS families FROM source_item WHERE p=? AND item=?",
    )
    .get(partition, item);
  if (!row) throw new Error(`no stored item: ${workId}`);
  return row;
}

const idOf = (hub: TestHub, workId: string) => stored(hub, workId).id;

/** The same read as a release that knows no assignee id keeps it: the id and
 * the decision behind it stay as they were, whoever is assigned now. */
async function readByOlderRelease(
  hub: TestHub,
  workId: string,
  atMs: number,
  facts: Facts,
) {
  const { partition, item } = itemOf(workId);
  const before = stored(hub, workId);
  await read(hub, workId, atMs, facts);
  const { assigneeId } = JSON.parse(before.families);
  const families = {
    ...JSON.parse(stored(hub, workId).families),
    assigneeId,
  };
  storeWork(hub, (db) => {
    db.run(
      "UPDATE source_item SET assignee_id=?,family_revision=? WHERE p=? AND item=?",
      [before.id, JSON.stringify(families), partition, item],
    );
  });
}

/** What the viewer with this Linear account sees under Mine. */
async function mine(hub: TestHub, id: string) {
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: LINEAR, id }],
  });
  const { status, payload } = await ask(
    hub,
    "feed",
    "/feed/work/list",
    asAlice,
    frame("work.list", { filter: { group: "queue", workScope: "mine" } }),
  );
  expect(status).toBe(200);
  const { items } = payload as unknown as {
    readonly items: readonly { readonly workId: string }[];
  };
  return items.map(({ workId }) => workId);
}

const decisions = (hub: TestHub) => hub.hub.partitionHead(PARTITION)?.sequence;

/** The same once the Hub has followed up on what it read, which goes on for a
 * moment after its start. */
async function settledDecisions(hub: TestHub) {
  for (let seen = decisions(hub), quiet = 0; ; ) {
    await Bun.sleep(20);
    const now = decisions(hub);
    quiet = now === seen && !hub.hub.isWriting() ? quiet + 1 : 0;
    seen = now;
    if (quiet === 10) return now;
  }
}

test("a start settles the ids an older release left behind, and only once", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openLinear(scratch);
  const now = scratch.clock.now();
  const [given, removed, unnamed, same, current] = [1, 2, 3, 4, 5].map(
    linearAt,
  ) as [string, string, string, string, string];
  for (const workId of [given, removed, unnamed, same, current])
    await read(hub, workId, now, ALICE);
  await readByOlderRelease(hub, given, now + 1, BOB);
  await readByOlderRelease(hub, removed, now + 1, {
    assignee: null,
    assigneeId: null,
  });
  await readByOlderRelease(hub, unnamed, now + 1, { assignee: "Bob" });
  await readByOlderRelease(hub, same, now + 1, ALICE);
  expect(idOf(hub, given)).toBe("alice-id");
  const before = decisions(hub) ?? 0;

  await hub.restart();
  expect(
    [given, removed, unnamed, same, current].map((id) => idOf(hub, id)),
  ).toEqual(["bob-id", null, null, "alice-id", "alice-id"]);
  expect(decisions(hub)).toBe(before + 1);
  expect(await mine(hub, "bob-id")).toEqual([given]);
  expect((await mine(hub, "alice-id")).sort()).toEqual([same, current]);

  const settled = await settledDecisions(hub);
  await hub.restart();
  expect(decisions(hub)).toBe(settled);
});

test("a start keeps an id that a later read gave without a name", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openLinear(scratch);
  const now = scratch.clock.now();
  const [given, cleared] = [linearAt(1), linearAt(2)];
  await read(hub, given, now, ALICE);
  await read(hub, given, now + 1, { assigneeId: "bob-id" });
  // The older release moved the name first, and this one then read the id.
  await read(hub, cleared, now, ALICE);
  await readByOlderRelease(hub, cleared, now + 1, BOB);
  await read(hub, cleared, now + 2, { assigneeId: "carol-id" });
  const before = await settledDecisions(hub);

  await hub.restart();
  expect(idOf(hub, given)).toBe("bob-id");
  expect(idOf(hub, cleared)).toBe("carol-id");
  expect(decisions(hub)).toBe(before);
});

test("a stale id goes when retention removed the read behind the name, until a read states it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openLinear(scratch);
  const now = scratch.clock.now();
  const workId = linearAt(1);
  await read(hub, workId, now, ALICE);
  await readByOlderRelease(hub, workId, now + 1, BOB);
  await read(hub, workId, now + 2, {});
  storeWork(hub, (db) => {
    trimEvidence(drizzle(db), PARTITION, now + 40 * DAY_MS);
    expect(
      db.query("SELECT 1 FROM observation WHERE p=?").all(PARTITION),
    ).toHaveLength(1);
  });

  await hub.restart();
  expect(idOf(hub, workId)).toBeNull();
  expect(await mine(hub, "alice-id")).toEqual([]);
  await read(hub, workId, now + 3, BOB);
  expect(idOf(hub, workId)).toBe("bob-id");
  expect(await mine(hub, "bob-id")).toEqual([workId]);
});

test("a GitHub issue keeps its id", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openLinear(scratch);
  const now = scratch.clock.now();
  const workId = `issue:${FORGE}:${WIDGETS.repositoryId}:70`;
  await read(hub, workId, now, ALICE);
  await readByOlderRelease(hub, workId, now + 1, BOB);
  const before = stored(hub, workId);

  await hub.restart();
  expect(before.id).toBe("alice-id");
  expect(stored(hub, workId)).toEqual(before);
});

test("more stale ids than one decision holds are all settled", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openLinear(scratch);
  const count = 101;
  await read(hub, linearAt(0), scratch.clock.now(), ALICE);
  await readByOlderRelease(hub, linearAt(0), scratch.clock.now() + 1, BOB);
  storeWork(hub, (db) => {
    const columns = db
      .query<{ name: string }, []>(
        "SELECT name FROM pragma_table_info('source_item') ORDER BY cid",
      )
      .all()
      .map(({ name }) => name);
    const values = columns.map((name) =>
      name === "item" ? "json_array('team',CAST(n.value AS TEXT))" : name,
    );
    db.run(`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value<${count - 1})
      INSERT INTO source_item (${columns}) SELECT ${values} FROM source_item,n WHERE p='${PARTITION}'`);
  });
  const before = decisions(hub) ?? 0;

  await hub.restart();
  using db = new Database(hub.config.databasePath, { readonly: true });
  expect(
    db
      .query(
        "SELECT count(*) AS count FROM source_item WHERE p=? AND assignee_id='alice-id'",
      )
      .get(PARTITION),
  ).toEqual({ count: 0 });
  expect(decisions(hub)).toBe(before + 2);
});

test("a backup from before the repair restores through it and the reads after it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openLinear(scratch);
  const now = scratch.clock.now();
  const workId = linearAt(1);
  await read(hub, workId, now, ALICE);
  await readByOlderRelease(hub, workId, now + 1, BOB);
  const { databasePath } = hub.config;
  const backup = join(scratch.directory, "backup.sqlite");
  const files = ["", "-wal", "-shm"];
  await hub.restart(0, "reconcile", () => {
    using db = new Database(databasePath, { readonly: true });
    db.run("VACUUM INTO ?", [backup]);
    // Provisioning writes no log entry, so it leaves the id to the start.
    provision(hub.config);
    expect(idOf(hub, workId)).toBe("alice-id");
  });
  expect(idOf(hub, workId)).toBe("bob-id");
  await read(hub, workId, now + 2, {
    assignee: "Carol",
    assigneeId: "carol-id",
  });

  await hub.restart(0, "restore", () => {
    for (const suffix of files)
      if (existsSync(databasePath + suffix)) rmSync(databasePath + suffix);
    copyFileSync(backup, databasePath);
    provision(hub.config);
    expect(idOf(hub, workId)).toBe("alice-id");
  });
  expect(idOf(hub, workId)).toBe("carol-id");
});

test("a start writes nothing when a newer assignee read agrees with the stored id", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openLinear(scratch);
  const now = scratch.clock.now();
  const workId = linearAt(1);
  await read(hub, workId, now, ALICE);
  await readByOlderRelease(hub, workId, now + 1, ALICE);
  const before = stored(hub, workId);
  const head = await settledDecisions(hub);

  await hub.restart();

  expect(decisions(hub)).toBe(head);
  expect(stored(hub, workId)).toEqual(before);
});
