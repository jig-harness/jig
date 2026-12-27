import { strict as assert } from "node:assert";
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  recoverHubStorage,
  type RecoveredHubStorage,
  type SourceTarget,
  type TrustedRead,
  type TrustedReadCommit,
} from "../../packages/hub/src/storage/index.ts";
import { EVENT_FAMILIES } from "../../design/hub-storage/families.ts";
import { accepted, databaseAt } from "./hub-storage-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";
import {
  approvedBy,
  checkRead,
  delivery,
  issue,
  issueRead,
  pull,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";

/** Every table these operations write. */
const TABLES = [
  "partition_head",
  "source_item",
  "item_edge",
  "item_facet",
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

async function readNow(
  hub: RecoveredHubStorage,
  target: SourceTarget,
  reads: readonly TrustedRead[],
  rest: Partial<TrustedReadCommit> = {},
) {
  expect(
    await hub.recordTrustedRead(
      readCommit(hub.captureSourceTarget(target), reads, rest),
    ),
  ).toEqual(accepted);
}

const commit = { ...pull, target: `["commit","${sha("a")}"]` };
/** People write titles, so the log must carry any text exactly. */
const ODD_TITLE = '{"a":[1]} \\ \u0000 \u001f\n\u2028 \u{1F680} \ufdd0 \\ufdd0';
const other = { ...issue, target: '["team","other"]' };
const scope = { kind: "issues", namespace: "team" } as const;

/** The issues a pull's forge says it closes. */
const closes = (peers: readonly SourceTarget[]) => ({
  links: [
    {
      producer: "forge",
      scope: "repository",
      factFamily: "closing-references",
      relation: "closes",
      peers: peers.map(({ partition, target }) => ({
        partition,
        item: target,
      })),
    } as const,
  ],
});

/** A change to a pull that turns out not to exist. */
async function driveAbsence(hub: RecoveredHubStorage) {
  const unseen = { ...pull, target: '["pull",404]' };
  expect(await hub.recordWebhookDelivery(delivery(unseen, "unseen"))).toEqual(
    accepted,
  );
  expect(
    await hub.recordTrustedAbsence({
      captured: hub.captureSourceTarget(unseen),
      verifiedAtMs: 600,
    }),
  ).toEqual(accepted);
  expect(hub.pendingSourceRefreshes(pull.partition, 5, 600)).toEqual([]);
}

/** A delivery, a failed read, a claim and reads that add and remove facts. */
async function drivePull(hub: RecoveredHubStorage) {
  expect(await hub.recordWebhookDelivery(delivery(pull, "opened"))).toEqual(
    accepted,
  );
  expect(
    await hub.recordCoverageGap({
      ...pull,
      reason: "breaker-open",
      holdUntilAtMs: 2_000,
      observedAtMs: 500,
    }),
  ).toEqual(accepted);
  expect(
    await hub.recordSourceObservation({
      ...pullRead({ title: "Claim" }),
      trust: "connector",
      coverage: "complete",
      observation: {
        ...pullRead({ title: "Claim" }).observation,
        sourceRevision: 1,
      },
    }),
  ).toEqual(accepted);
  const first = pullRead({
    approvalEvidence: approvedBy(["one"]),
    pullLabels: ["first", "second"],
    title: ODD_TITLE,
  });
  await readNow(hub, pull, [first], closes([issue, other]));
  await readNow(hub, commit, [
    checkRead("build", "passed"),
    checkRead("lint", "failed"),
  ]);
  expect(hub.sourceItem(pull.partition, pull.target)?.title).toBe(ODD_TITLE);
  await readNow(hub, commit, []);
  await readNow(
    hub,
    pull,
    [pullRead({ headSha: sha("c"), pullLabels: ["second"] })],
    closes([other]),
  );
}

async function driveIssues(hub: RecoveredHubStorage) {
  const blocker = {
    trackerInstanceId: "tracker",
    namespace: "team",
    issueId: "blocker",
    issueKey: "TEAM-1",
  };
  for (const itemId of ["item", "other"])
    await readNow(hub, { ...issue, target: `["team","${itemId}"]` }, [
      issueRead(
        { itemId, issueLabels: ["bug"], blockedBy: [blocker] },
        "repository",
      ),
    ]);
}

async function scan(
  hub: RecoveredHubStorage,
  scanBoundaryId: string,
  presentIds: readonly string[],
) {
  const boundary = {
    partition: issue.partition,
    scanBoundaryId,
    grantRevision: 1,
  };
  expect(
    await hub.startInventoryScan({ ...boundary, scope, nowMs: 3_000 }),
  ).toEqual(accepted);
  expect(
    await hub.recordInventoryPage({
      ...boundary,
      pageSeq: 1,
      totalPages: 1,
      complete: true,
      presentIds,
      nowMs: 3_100,
    }),
  ).toEqual(accepted);
  return boundary;
}

/** One scan marks both issues and deletes one, the next unmarks the other. */
async function driveScans(hub: RecoveredHubStorage) {
  const boundary = await scan(hub, "first", []);
  const marked = hub.sourceItem(issue.partition, issue.target);
  assert(marked);
  expect(marked.verification).toBe("stale-unverified");
  expect(
    await hub.confirmInventoryDeletion({
      ...boundary,
      item: other.target,
      captured: hub.captureSourceTarget(other),
      verifiedAtMs: 3_200,
      nowMs: 3_300,
    }),
  ).toEqual(accepted);
  await scan(hub, "second", ["item"]);
  expect(hub.sourceItem(issue.partition, issue.target)).toEqual({
    ...marked,
    verification: "current",
  });
}

/** Touch every operation, including each kind of removal. */
async function drive(hub: RecoveredHubStorage) {
  await driveAbsence(hub);
  await drivePull(hub);
  await driveIssues(hub);
  await driveScans(hub);
  const next = hub.nextSourceInvalidation(pull.partition);
  assert(next);
  expect(await hub.applySourceInvalidation(next)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(next, 3_400)).toEqual(accepted);
}

test("replay through the recovery log reproduces every source row", async () => {
  using f = recoveryFixture();
  const databasePath = join(f.dir, "genesis.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  using hub = await open(f);
  await drive(hub);
  const original = rows(f.db);
  for (const { table, rows } of original)
    expect(rows.length, table).toBeGreaterThan(0);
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
  for (const { partition, target } of [pull, issue]) {
    expect(recovered.sourceItem(partition, target)).toEqual(
      hub.sourceItem(partition, target),
    );
    expect(recovered.sourceLinks(partition, target)).toEqual(
      hub.sourceLinks(partition, target),
    );
  }
  expect(recovered.sourceItem(other.partition, other.target)).toBeUndefined();
  expect(recovered.inventoryScan(issue.partition, "first")).toEqual(
    hub.inventoryScan(issue.partition, "first"),
  );
  // The second scan saw the item that the first one missed.
  expect(
    recovered.inventoryDeletionCandidates(issue.partition, "first", 5),
  ).toEqual([]);
  expect(recovered.issueNamespaces(issue.partition, "item")).toEqual(["team"]);
});

test("every source event is registered, with exactly its registered fields", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  await drive(hub);
  const written = f.db
    .query<{ family: string; body: string }, []>(
      "SELECT family,body FROM event_record ORDER BY family",
    )
    .all();
  const families = [
    "connector-hint",
    "coverage-gap",
    "delivery-refresh",
    "inventory-deletion",
    "inventory-page",
    "inventory-scan",
    "link",
    "readiness-attempt",
    "trusted-confirmation",
  ] as const;
  expect([...new Set(written.map(({ family }) => family))]).toEqual(
    [...families, "approval", "delivery"].sort(),
  );
  for (const name of families) {
    const fields = [...EVENT_FAMILIES[name].bodyFields, "version"].sort();
    for (const { family, body } of written)
      if (family === name)
        expect(Object.keys(JSON.parse(body)).sort(), name).toEqual(fields);
  }
});

test("a delivery queued ahead of a read's write refuses the read", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const captured = hub.captureSourceTarget(pull);
  // Both wait for the one writer; the delivery arrived first.
  const landed = hub.recordWebhookDelivery(delivery(pull, "opened"));
  const read = hub.recordTrustedRead(readCommit(captured, [pullRead()]));
  expect(await landed).toEqual(accepted);
  expect(await read).toEqual({ ok: false, code: "stale-evidence" });
  expect(hub.sourceItem(pull.partition, pull.target)).toBeUndefined();
  await readNow(hub, pull, [pullRead()]);
  expect(hub.sourceItem(pull.partition, pull.target)).toMatchObject({
    evidenceRevision: hub.partitionHead(pull.partition)?.sequence,
  });
});
