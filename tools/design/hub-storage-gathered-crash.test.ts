// A pass's gathered source reads are one decision. A crash on either side of
// its log append leaves all of it or none of it, a restart replays it once, and
// a part that fails inside the decision is rolled back alone.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import type {
  RecoveredHubStorage,
  SourceTarget,
} from "../../packages/hub/src/storage/index.ts";
import { accepted } from "./hub-storage-fixture.ts";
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
  "coverage_gap",
];
function rows(path: string) {
  using db = new Database(path, { readonly: true });
  const names = new Set(
    db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table'",
      )
      .all()
      .map(({ name }) => name),
  );
  return TABLES.filter((t) => names.has(t)).map((table) => ({
    table,
    rows: db
      .query(`SELECT * FROM ${table}`)
      .values()
      .map((row) =>
        JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? `${v}` : v)),
      )
      .sort(),
  }));
}
const seq = (hub: RecoveredHubStorage) =>
  hub.partitionHead(pull.partition)?.sequence;
async function delivered(hub: RecoveredHubStorage, target: SourceTarget) {
  expect(
    await hub.recordWebhookDelivery(delivery(target, target.target)),
  ).toEqual(accepted);
}
function keepPass(hub: RecoveredHubStorage) {
  const [seven, eight, nine] = pulls.map((t) => hub.captureSourceTarget(t));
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
const settle = (ps: Promise<unknown>[]) =>
  Promise.allSettled(ps).then((r) =>
    r.map((x) =>
      x.status === "fulfilled" ? x.value : { rejected: String(x.reason) },
    ),
  );

test("crash after the gathered entry reached the log: the next start replays all of it, once", async () => {
  using f = recoveryFixture();
  let crashAfter = false;
  const log: HostedRecoveryLog = {
    ...f.anchor,
    async append(input) {
      const done = await f.anchor.append(input);
      if (crashAfter) throw new Error("killed after append");
      return done;
    },
  };
  let before: number | undefined;
  let fence: RecoveredHubStorage["fence"] | undefined;
  {
    const hub = await open(f, { log });
    for (const t of pulls) await delivered(hub, t);
    before = seq(hub);
    assert(before !== undefined);
    crashAfter = true;
    const answers = await settle(keepPass(hub));
    // Nobody is told "accepted" for a write whose local commit did not happen.
    for (const a of answers) expect(a).not.toEqual(accepted);
    expect(hub.serving()).toBe(false);
    expect(hub.sourceItem(pull.partition, '["pull",7]')).toBeUndefined();
    // A crash: the Hub is dropped without stop().
    fence = hub.fence;
    hub[Symbol.dispose]();
  }
  {
    using next = await open(f, { expectedFence: fence });
    fence = next.fence;
    expect(seq(next)).toBe(before + 1);
    expect(next.sourceItem(pull.partition, '["pull",7]')).toBeDefined();
    expect(next.sourceItem(pull.partition, '["pull",8]')).toBeDefined();
    expect(next.openCoverageGaps(pull.partition, 5)).toMatchObject([
      { target: '["pull",9]', reason: "server-fault" },
    ]);
  }
  const once = rows(f.config.databasePath);
  {
    using again = await open(f, { expectedFence: fence });
    expect(seq(again)).toBe(before + 1);
  }
  expect(rows(f.config.databasePath)).toEqual(once);
});

test("crash before the gathered entry reached the log: nothing was acknowledged, nothing appears", async () => {
  using f = recoveryFixture();
  let fail = false;
  const log: HostedRecoveryLog = {
    ...f.anchor,
    async append(input) {
      if (fail) throw new Error("killed before append");
      return f.anchor.append(input);
    },
  };
  let before: number | undefined;
  let fence: RecoveredHubStorage["fence"] | undefined;
  {
    const hub = await open(f, { log });
    for (const t of pulls) await delivered(hub, t);
    before = seq(hub);
    fail = true;
    const answers = await settle(keepPass(hub));
    for (const a of answers) expect(a).not.toEqual(accepted);
    fence = hub.fence;
    hub[Symbol.dispose]();
  }
  using next = await open(f, { expectedFence: fence });
  expect(seq(next)).toBe(before);
  expect(next.sourceItem(pull.partition, '["pull",7]')).toBeUndefined();
  expect(next.openCoverageGaps(pull.partition, 5)).toEqual([]);
  // The pass can be made again in full after the restart.
  expect(await Promise.all(keepPass(next))).toEqual([
    accepted,
    accepted,
    accepted,
  ]);
  expect(seq(next)).toBe((before ?? 0) + 1);
});

test("a part that throws inside the gathered decision fails alone and the others commit as one entry", async () => {
  using f = recoveryFixture();
  const hub = await open(f);
  try {
    for (const t of pulls) await delivered(hub, t);
    const before = seq(hub);
    assert(before !== undefined);
    // A statement of pull 8's write fails inside its decide.
    f.db.run(`CREATE TRIGGER probe_abort BEFORE INSERT ON source_item
      WHEN NEW.item = '["pull",8]' BEGIN SELECT RAISE(ABORT, 'probe'); END`);
    const answers = await settle(keepPass(hub));
    expect(answers[0]).toEqual(accepted);
    expect(answers[1]).toHaveProperty("rejected");
    expect(answers[2]).toEqual(accepted);
    expect(seq(hub)).toBe(before + 1);
    expect(hub.serving()).toBe(true);
    expect(hub.sourceItem(pull.partition, '["pull",7]')).toBeDefined();
    expect(hub.sourceItem(pull.partition, '["pull",8]')).toBeUndefined();
    f.db.run("DROP TRIGGER probe_abort");
  } finally {
    hub[Symbol.dispose]();
  }
});
