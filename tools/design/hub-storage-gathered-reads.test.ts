import { strict as assert } from "node:assert";
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  recoverHubStorage,
  type RecoveredHubStorage,
  type SourceTarget,
} from "../../packages/hub/src/storage/index.ts";
import { recoveryRows } from "../../packages/hub/src/storage/row-changes.ts";
import {
  accepted,
  fixture,
  databaseAt,
  onPostgres,
} from "./hub-storage-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import {
  delivery,
  pull,
  pullRead,
  readCommit,
} from "./hub-storage-read-fixture.ts";

const pulls = [7, 8, 9].map((number) => ({
  ...pull,
  target: `["pull",${number}]`,
  number,
}));

const TABLES = [
  "partition_head",
  "source_item",
  "event_record",
  "observation",
  "source_fence",
  "invalidation",
  "work_input",
];

function rows(db: Database) {
  return TABLES.map((table) => ({
    table,
    rows: db
      .query(`SELECT * FROM ${table}`)
      .values()
      .map((row) => JSON.stringify(row))
      .sort(),
  }));
}

const sequence = (hub: RecoveredHubStorage) =>
  hub.partitionHead(pull.partition)?.sequence;

async function delivered(hub: RecoveredHubStorage, target: SourceTarget) {
  expect(
    await hub.recordWebhookDelivery(delivery(target, target.target)),
  ).toEqual(accepted);
}

/** Two reads and a failed one, kept as one pass keeps them. */
function keepPass(hub: RecoveredHubStorage) {
  const [seven, eight, nine] = pulls.map((target) =>
    hub.captureSourceTarget(target),
  );
  assert(seven && eight && nine);
  return hub.recordReadsTogether((writes) => [
    writes.recordTrustedRead(readCommit(seven, [pullRead()])),
    writes.recordTrustedRead(readCommit(eight, [pullRead({ prNumber: 8 })])),
    writes.recordCoverageGap({
      ...nine,
      reason: "server-fault",
      holdUntilAtMs: 2_000,
      observedAtMs: 960,
    }),
  ]);
}

test("the writes of one pass in one partition are one decision, which replay restores", async () => {
  using f = recoveryFixture();
  const databasePath = join(f.dir, "genesis.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  using hub = await open(f);
  for (const target of pulls) await delivered(hub, target);
  const before = sequence(hub);
  assert(before !== undefined);
  expect(await Promise.all(keepPass(hub))).toEqual([
    accepted,
    accepted,
    accepted,
  ]);
  // One log entry, so one commit of the log and one of the database.
  expect(sequence(hub)).toBe(before + 1);
  for (const { partition, target } of pulls.slice(0, 2))
    expect(hub.sourceItem(partition, target)).toBeDefined();
  expect(hub.openCoverageGaps(pull.partition, 5)).toMatchObject([
    { target: '["pull",9]', reason: "server-fault" },
  ]);
  const original = rows(f.db);
  const next = await recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: hub.fence,
      reason: "restore",
      now: () => 4_000,
    },
  );
  if (!next.ok) assert.fail(next.code);
  using recovered = next.value;
  using restored = databaseAt(databasePath, {
    readonly: true,
    safeIntegers: false,
  });
  expect(rows(restored)).toEqual(original);
  expect(recovered.sourceItem(pull.partition, '["pull",8]')).toEqual(
    hub.sourceItem(pull.partition, '["pull",8]'),
  );
});

test("a write that refuses keeps its own answer and leaves the others in force", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  for (const target of pulls) await delivered(hub, target);
  const [seven, eight] = pulls.map((target) => hub.captureSourceTarget(target));
  assert(seven && eight);
  // A newer delivery moved the fence of pull 8 after its capture.
  expect(
    await hub.recordWebhookDelivery(
      delivery({ ...pull, target: '["pull",8]' }, "again", 960),
    ),
  ).toEqual(accepted);
  const before = sequence(hub);
  assert(before !== undefined);
  expect(
    await Promise.all(
      hub.recordReadsTogether((writes) => [
        writes.recordTrustedRead(readCommit(seven, [pullRead()])),
        writes.recordTrustedRead(
          readCommit(eight, [pullRead({ prNumber: 8 })]),
        ),
      ]),
    ),
  ).toEqual([accepted, { ok: false, code: "stale-evidence" }]);
  expect(sequence(hub)).toBe(before + 1);
  expect(hub.sourceItem(pull.partition, '["pull",7]')).toBeDefined();
  expect(hub.sourceItem(pull.partition, '["pull",8]')).toBeUndefined();
});

test("writes that change nothing make no decision", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  for (const target of pulls) await delivered(hub, target);
  const [seven, eight] = pulls.map((target) => hub.captureSourceTarget(target));
  assert(seven && eight);
  expect(
    await hub.recordWebhookDelivery(
      delivery({ ...pull, target: '["pull",7]' }, "again", 960),
    ),
  ).toEqual(accepted);
  const before = sequence(hub);
  expect(
    await Promise.all(
      hub.recordReadsTogether((writes) => [
        writes.recordTrustedRead(readCommit(seven, [pullRead()])),
        writes.recordReadinessAttempt({ ...seven, atMs: 960, sent: false }),
      ]),
    ),
  ).toEqual([
    { ok: false, code: "stale-evidence" },
    { ok: false, code: "stale-evidence" },
  ]);
  expect(sequence(hub)).toBe(before);
});

test("a write asked for before a throw is still decided", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  for (const target of pulls) await delivered(hub, target);
  const seven = hub.captureSourceTarget(pulls[0] ?? pull);
  let first: Promise<unknown> | undefined;
  expect(() =>
    hub.recordReadsTogether((writes) => {
      first = writes.recordTrustedRead(readCommit(seven, [pullRead()]));
      throw new Error("later input");
    }),
  ).toThrow("later input");
  expect(await first).toEqual(accepted);
  expect(hub.sourceItem(pull.partition, '["pull",7]')).toBeDefined();
});

test("a gathered write keeps its place before a write asked for after it", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  for (const target of pulls) await delivered(hub, target);
  const seven = hub.captureSourceTarget(pulls[0] ?? pull);
  let later: Promise<unknown> | undefined;
  const [read] = hub.recordReadsTogether((writes) => {
    const asked = writes.recordTrustedRead(readCommit(seven, [pullRead()]));
    later = hub.recordWebhookDelivery(
      delivery({ ...pull, target: '["pull",7]' }, "later", 960),
    );
    return [asked];
  });
  expect(await read).toEqual(accepted);
  expect(await later).toEqual(accepted);
});

test("a write that changes nothing answers so beside one that changes", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  for (const target of pulls) await delivered(hub, target);
  const gap = {
    ...pull,
    target: '["pull",9]',
    reason: "server-fault",
    holdUntilAtMs: 2_000,
    observedAtMs: 960,
  } as const;
  expect(await hub.recordCoverageGap(gap)).toEqual(accepted);
  const seven = hub.captureSourceTarget(pulls[0] ?? pull);
  const before = sequence(hub);
  assert(before !== undefined);
  expect(
    await Promise.all(
      hub.recordReadsTogether((writes) => [
        writes.recordTrustedRead(readCommit(seven, [pullRead()])),
        writes.recordCoverageGap(gap),
      ]),
    ),
  ).toEqual([accepted, { ok: true, changed: false }]);
  expect(sequence(hub)).toBe(before + 1);
});

test.skipIf(onPostgres)(
  "the capture check counts the changes a rolled-back savepoint undid",
  () => {
    using f = fixture();
    // The Hub's writer reads integers as BigInt, as the check expects.
    using db = databaseAt(f.config.databasePath, { safeIntegers: true });
    const capture = recoveryRows(db).capture();
    const total = () =>
      db.query<{ n: bigint }, []>("SELECT total_changes() AS n").get()?.n ?? 0n;
    const insert = (number: number) =>
      db.run(
        `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
      family_revision,evidence_rev,presence,author)
      VALUES (?,?,'pull','open','repository',?,'{}',1,'{}','robot')`,
        [pull.partition, `["pull",${number}]`, number],
      );
    db.run("BEGIN IMMEDIATE");
    try {
      const changes = capture(pull.partition);
      const before = total();
      db.run("SAVEPOINT undone");
      insert(1);
      db.run("ROLLBACK TO undone");
      db.run("RELEASE undone");
      const discarded = total() - before;
      insert(2);
      expect(() => changes()).toThrow();
      const kept = JSON.parse(new TextDecoder().decode(changes(discarded)));
      expect(kept).toHaveLength(1);
      expect(JSON.parse(kept[0].after_row)).toContain('["pull",2]');
    } finally {
      db.run("ROLLBACK");
    }
  },
);
