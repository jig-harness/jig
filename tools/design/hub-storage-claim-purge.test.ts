// A purge of a repository leaves nothing that claims copied of its work, and
// takes nothing from another repository.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { claimed, issueOf, rows } from "./hub-claim-facts-fixture.ts";
import {
  ALPHA,
  BETA,
  DAY,
  type Delivery,
  HOUR,
  helpersOf,
  type MeasuredHub,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { databaseAt, onPostgres } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  open,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const accepted = { ok: true, changed: true } as const;

/** An issue of BETA's repository. */
const OTHER = issueOf(BETA, "21", "c");
/** One of ALPHA's whose work acts on BETA's pull request too. */
const JOINT = issueOf(ALPHA, "22", "d");
const KEPT = issueOf(ALPHA, "23", "e");
const ALL = ["alpha", "beta", OTHER.workId, JOINT.workId, KEPT.workId];
const LEFT = ["alpha", KEPT.workId];

/** Claims on work of two repositories, an hour before the next step. */
async function claimedInTwo(f: Fixture) {
  const m = await startedHub(f);
  for (const work of [OTHER, JOINT, KEPT]) {
    const [, , , itemId = ""] = work.workId.split(":");
    await m.readIssue(work, { itemId, issueLabels: ["size:m"] });
    await m.startAttempt(
      work,
      1,
      work === JOINT ? [work.issue, BETA.pull] : [work.issue],
    );
  }
  await m.settle();
  expect(claimed(f)).toEqual(ALL);
  m.clock.ms += HOUR;
  return m;
}

const purgeOther = async ({ hub }: MeasuredHub) =>
  expect(
    await hub.purgeMeasurements({
      repositoryId: "other",
      repoId: "owner/other",
    }),
  ).toEqual(accepted);

test("a purge takes the claims of its repository's work, and nothing brings them back", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  // The issue belongs to another repository now, but did not at its claim.
  await m.readIssue(
    { ...OTHER, repositoryId: "repository" },
    { itemId: "21", issueLabels: ["size:l"] },
  );
  const before = join(f.dir, "before-purge.sqlite");
  f.db.query("VACUUM INTO ?").run(before);
  await purgeOther(m);
  await m.settle();
  expect(claimed(f)).toEqual(LEFT);

  // Reading the issue again, another day and another start change nothing.
  m.clock.ms += DAY;
  await m.readIssue(OTHER, { itemId: "21", issueLabels: ["size:s"] });
  await m.settle();
  let { fence } = m.hub;
  await m.hub.stop();
  const next = helpersOf(
    await open(f, { expectedFence: fence, now: () => m.clock.ms }),
    m.clock,
  );
  await next.settle();
  expect(claimed(f)).toEqual(LEFT);
  // Work of the same repository that is claimed after the purge is kept.
  await next.report(OTHER, { outcome: "failed" });
  await next.startAttempt({ ...OTHER, leaseId: "f".repeat(32) }, 2, [
    OTHER.issue,
  ]);
  await next.settle();
  const kept = ["alpha", OTHER.workId, KEPT.workId];
  expect(claimed(f)).toEqual(kept);
  ({ fence } = next.hub);
  await next.hub.stop();

  // A copy from before the purge learns of it from the log.
  const copy = { ...f, config: { ...f.config, databasePath: before } };
  const old = helpersOf(
    await open(copy, {
      expectedFence: fence,
      reason: "restore",
      now: () => m.clock.ms,
    }),
    m.clock,
  );
  using _old = old.hub;
  await old.settle();
  using db = databaseAt(before, { readonly: true });
  expect(claimed({ ...copy, db })).toEqual(kept);
});

test("claims that a purge left behind go at the next start", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  await purgeOther(m);
  await m.settle();
  const { fence } = m.hub;
  await m.hub.stop();
  // A Hub that does not know these rows carried the purge out, page for page.
  f.db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1200)
      SELECT 'work','claim-facts','work-'||(10000+i),1,CASE WHEN i%2=0 THEN '["other"]' ELSE '["repository"]' END,${NOON},'{}' FROM n`,
  );
  const next = helpersOf(
    await open(f, { expectedFence: fence, now: () => m.clock.ms }),
    m.clock,
  );
  using _next = next.hub;
  await next.settle();
  expect(claimed(f)).toHaveLength(LEFT.length + 600);
  expect(
    rows(f, "claim-facts").some(({ binding }) => binding === '["other"]'),
  ).toBe(false);
});

test.each([
  "{",
  "",
  "null",
  "[]",
  '{"inputs":{}}',
  '{"inputs":[1,{"partition":1,"target":"x"}]}',
])("the offer %p of other work stops no purge", async (payload) => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  using _hub = m.hub;
  f.db.run("UPDATE offer SET payload=? WHERE work_id=?", [
    payload,
    KEPT.workId,
  ]);
  await purgeOther(m);
  await m.settle();
  expect(claimed(f)).toEqual(LEFT);
});

test("a purge finds an issue that moved in, also when its offer is damaged", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  using _hub = m.hub;
  await m.readIssue(
    { ...KEPT, repositoryId: "other" },
    { itemId: "23", issueLabels: ["size:m"] },
  );
  f.db.run("UPDATE offer SET payload='{' WHERE work_id=?", [KEPT.workId]);
  await purgeOther(m);
  await m.settle();
  expect(claimed(f)).toEqual(["alpha"]);
});

test("a purge covers the claim that it meets, and none after it", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  const next = issueOf(BETA, "24", "f");
  const late = issueOf(BETA, "25", "1");
  for (const work of [next, late])
    await m.readIssue(work, { itemId: work === next ? "24" : "25" });
  await Promise.all([m.startAttempt(next, 1, [next.issue]), purgeOther(m)]);
  await m.settle();
  expect(claimed(f)).toEqual(LEFT);
  // The clock has not moved, so the purge reaches this claim as well.
  await m.startAttempt(late, 1, [late.issue]);
  await m.settle();
  expect(claimed(f)).toEqual(LEFT);

  m.clock.ms += 1;
  await m.report(late, { outcome: "failed" });
  await m.startAttempt({ ...late, leaseId: "2".repeat(32) }, 2, [late.issue]);
  await m.settle();
  const kept = ["alpha", KEPT.workId, late.workId];
  expect(claimed(f)).toEqual(kept);
  const { fence } = m.hub;
  await m.hub.stop();
  const again = helpersOf(
    await open(f, { expectedFence: fence, now: () => m.clock.ms }),
    m.clock,
  );
  using _again = again.hub;
  await again.settle();
  expect(claimed(f)).toEqual(kept);
});

/** An issue of the forge, whose key names its repository. */
const forgeIssue = (work: Delivery, number: string, lease: string) => ({
  ...work,
  workId: `issue:forge:${work.repositoryId}:${number}`,
  issue: {
    partition: trackerPartition("forge"),
    target: JSON.stringify([work.repositoryId, number]),
  },
  leaseId: lease.repeat(32),
});
const SECRET = [
  "type:zz-type",
  "size:zz-size",
  "area:zz-area",
  "priority:zz-p",
];

test("a purge leaves nothing of a repository in any claim, whatever its shape", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  expect(await m.hub.addPartition(trackerPartition("forge"))).toEqual(accepted);
  const read = (
    work: Delivery,
    facts: Parameters<typeof m.readIssue>[1] = {},
  ) => {
    const [, sourceInstanceId = "", namespace = "", itemId = ""] =
      work.workId.split(":");
    return m.readIssue(work, { sourceInstanceId, namespace, itemId, ...facts });
  };
  const purged = [
    issueOf(BETA, "41", "1"),
    forgeIssue(BETA, "42", "2"),
    issueOf(BETA, "43", "3"),
    issueOf(BETA, "44", "4"),
    issueOf(BETA, "45", "5"),
    issueOf(ALPHA, "46", "6"),
  ] as const;
  const [, keyed, unbound, unread, movedOut, movedIn] = purged;
  const below = forgeIssue(ALPHA, "51", "7");
  const linked = issueOf(ALPHA, "52", "8");
  const own = issueOf(ALPHA, "53", "9");
  const unseen = forgeIssue(ALPHA, "54", "a1");
  const torn = issueOf(ALPHA, "55", "b1");
  const pullWork = {
    ...BETA,
    workId: "pull:forge:other:7",
    leaseId: "0".repeat(32),
  };
  for (const work of purged) {
    await read(work, { issueLabels: SECRET });
    await m.startAttempt(work, 1, [work.issue]);
  }
  await read(below, {
    issueLabels: ["size:m"],
    parentIssueRef: {
      trackerInstanceId: "forge",
      namespace: "other",
      issueId: "42",
      issueKey: "42",
    },
  });
  await read(linked, { issueLabels: ["size:m"], parentIssueId: "41" });
  await read(own, { issueLabels: ["size:m"], parentIssueId: "52" });
  // Nobody read this parent, so its key alone names the repository.
  await read(unseen, {
    issueLabels: ["size:m"],
    parentIssueRef: {
      trackerInstanceId: "forge",
      namespace: "other",
      issueId: "48",
      issueKey: "48",
    },
  });
  await read(torn, { issueLabels: ["size:m"] });
  for (const work of [below, linked, own, unseen, torn])
    await m.startAttempt(work, 1, [work.issue]);
  await m.startAttempt(pullWork, 1, [BETA.pull]);
  const before = rows(f, "claim-facts");
  // Every damage that a row or an offer can have, and both ways to move.
  const damage = (column: string, work: Delivery, value: string) =>
    f.db.run(
      `UPDATE event_record SET ${column}=? WHERE family='claim-facts' AND entity=?`,
      [value, work.workId],
    );
  damage("binding", keyed, "{");
  damage("binding", unbound, "[]");
  damage("body", unread, '{"size":"zz-size","parent":"other');
  // Of another repository, but nobody can say whose parent it names.
  damage("body", torn, '{"parent":{"id":"issue:forge:other:42"');
  f.db.run("DELETE FROM source_item WHERE item=?", [keyed.issue.target]);
  await read({ ...movedOut, repositoryId: "repository" });
  await read({ ...movedIn, repositoryId: "other" });
  f.db.run(
    "UPDATE offer SET payload='{' WHERE work_id<>'alpha' AND work_id<>'beta'",
  );
  await m.settle();
  const copy = join(f.dir, "before-purge.sqlite");
  f.db.query("VACUUM INTO ?").run(copy);
  m.clock.ms += HOUR;
  await purgeOther(m);
  await m.settle();

  const theirs = [below, linked, own, unseen].map(({ workId }) => workId);
  const expected = before
    .filter(({ entity }) => entity === "alpha" || theirs.includes(entity))
    .map((row) => {
      const { parent, ...body } = row.body as { parent?: object };
      // A parent in the purged repository goes, and nothing else of the row.
      return row.entity === own.workId ? row : { ...row, body };
    });
  expect(expected).toHaveLength(5);
  const isClean = (at: Fixture) => {
    const kept = rows(at, "claim-facts");
    expect(kept).toEqual(expected);
    expect(JSON.stringify(kept)).not.toMatch(/other|zz-|:4\d"/);
  };
  isClean(f);

  let { fence } = m.hub;
  await m.hub.stop();
  const next = helpersOf(
    await open(f, { expectedFence: fence, now: () => m.clock.ms }),
    m.clock,
  );
  await next.settle();
  isClean(f);
  ({ fence } = next.hub);
  await next.hub.stop();

  const restored = { ...f, config: { ...f.config, databasePath: copy } };
  const old = helpersOf(
    await open(restored, {
      expectedFence: fence,
      reason: "restore",
      now: () => m.clock.ms,
    }),
    m.clock,
  );
  using _old = old.hub;
  await old.settle();
  using db = databaseAt(copy, { readonly: true });
  isClean({ ...restored, db });
});

test.each(["{", '[""]'])(
  "a purge takes a row whose repositories read %p",
  async (binding) => {
    using f = recoveryFixture();
    const m = await claimedInTwo(f);
    using _hub = m.hub;
    // It moved out, and neither its offer nor its row says where it was.
    await m.readIssue(
      { ...OTHER, repositoryId: "repository" },
      { itemId: "21", issueLabels: ["size:m"] },
    );
    f.db.run("UPDATE offer SET payload='{' WHERE work_id=?", [OTHER.workId]);
    f.db.run(
      "UPDATE event_record SET binding=? WHERE family='claim-facts' AND entity=?",
      [binding, OTHER.workId],
    );
    await purgeOther(m);
    await m.settle();
    expect(claimed(f)).toEqual(LEFT);
  },
);

test.each([
  '"issue:forge:other:42"',
  "{}",
  '{"id":"other"}',
  '{"id":"issue:tracker:team:99","repository":["other"]}',
  '{"id":"issue:tracker:team:99","repository":""}',
])("a purge takes the parent %p, which nobody can read", async (parent) => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  using _hub = m.hub;
  f.db.run(
    "UPDATE event_record SET body=? WHERE family='claim-facts' AND entity=?",
    [`{"parent":${parent},"size":"m","version":1}`, KEPT.workId],
  );
  await purgeOther(m);
  await m.settle();
  expect(claimed(f)).toEqual(LEFT);
  expect(
    rows(f, "claim-facts").find(({ entity }) => entity === KEPT.workId)?.body,
  ).toEqual({ size: "m", version: 1 });
});

test("a purge finds a parent in a repository that this Hub never served", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  using _hub = m.hub;
  const child = issueOf(ALPHA, "26", "7");
  await m.readIssue(child, {
    itemId: "26",
    parentIssueRef: {
      trackerInstanceId: "forge",
      namespace: "unserved",
      issueId: "48",
      issueKey: "48",
    },
  });
  await m.startAttempt(child, 1, [child.issue]);
  const bodyOf = () =>
    rows(f, "claim-facts").find(({ entity }) => entity === child.workId)?.body;
  expect(bodyOf()).toEqual({
    parent: { id: "issue:forge:unserved:48" },
    version: 1,
  });
  m.clock.ms += HOUR;
  expect(
    await m.hub.purgeMeasurements({
      repositoryId: "unserved",
      repoId: "owner/unserved",
    }),
  ).toEqual(accepted);
  await m.settle();
  expect(bodyOf()).toEqual({ version: 1 });
});

test("a purge ends a claim when nothing says whose it is", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  using _hub = m.hub;
  f.db.run('DELETE FROM source_item WHERE item=\'["team","21"]\'');
  f.db.run("UPDATE offer SET payload='{' WHERE work_id=?", [OTHER.workId]);
  f.db.run(
    "UPDATE event_record SET binding='[]' WHERE family='claim-facts' AND entity=?",
    [OTHER.workId],
  );
  // One that nothing gives a repository either, claimed after the purge.
  const after = "issue:tracker:team:99";
  f.db.run(
    `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work','claim-facts',?,1,'[]',?,'{"version":1}')`,
    [after, m.clock.ms + 1],
  );
  await purgeOther(m);
  await m.settle();
  expect(claimed(f)).toEqual([...LEFT, after]);
});

test("a purge takes a parent when nothing says whose it is", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  using _hub = m.hub;
  f.db.run(
    "UPDATE event_record SET body=? WHERE family='claim-facts' AND entity=?",
    ['{"parent":{"id":"issue:tracker:team:99"},"version":1}', KEPT.workId],
  );
  await purgeOther(m);
  await m.settle();
  expect(claimed(f)).toEqual(LEFT);
  expect(
    rows(f, "claim-facts").find(({ entity }) => entity === KEPT.workId)?.body,
  ).toEqual({ version: 1 });
});

test("a purge ends the rows it means, whatever numbers they have", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  using _hub = m.hub;
  // Two row numbers that are one and the same as numbers of JavaScript.
  const add = (rowid: string, entity: string, binding: string, body: string) =>
    f.db.run(
      `INSERT INTO event_record(rowid,p,family,entity,revision,binding,occurred_ms,body)
        ${onPostgres ? "OVERRIDING SYSTEM VALUE " : ""}VALUES (${rowid},'work','claim-facts',?,1,?,${NOON},?)`,
      [entity, binding, body],
    );
  const mine = '["repository"]';
  add("9007199254740992", "zz-1", mine, '{"size":"l","version":1}');
  add(
    "9007199254740993",
    "zz-2",
    mine,
    '{"parent":{"id":"issue:forge:other:42"},"size":"s","version":1}',
  );
  add("9007199254740995", "zz-3", '["other"]', '{"version":1}');
  await purgeOther(m);
  await m.settle();
  expect(claimed(f)).toEqual([...LEFT, "zz-1", "zz-2"]);
  expect(
    rows(f, "claim-facts")
      .slice(-2)
      .map(({ body }) => body),
  ).toEqual([
    { size: "l", version: 1 },
    { size: "s", version: 1 },
  ]);
});

test("a start looks again at every row, and leaves fields that it doesn't know", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  await purgeOther(m);
  m.clock.ms += 1;
  await m.settle();
  // The Hub that carried the purge out left a field that it did not know.
  const later = { later: "other", version: 1 };
  f.db.run(
    "UPDATE event_record SET body=? WHERE family='claim-facts' AND entity=?",
    [
      JSON.stringify({ ...later, parent: { id: "issue:forge:other:42" } }),
      KEPT.workId,
    ],
  );
  await m.settle();
  const bodyOf = () =>
    rows(f, "claim-facts").find(({ entity }) => entity === KEPT.workId)?.body;
  expect(bodyOf()).toHaveProperty("parent");
  const { fence } = m.hub;
  await m.hub.stop();
  // The next one knows `parent`, and takes it out of the same row.
  const next = helpersOf(
    await open(f, { expectedFence: fence, now: () => m.clock.ms }),
    m.clock,
  );
  using _next = next.hub;
  await next.settle();
  expect(bodyOf()).toEqual(later);
});

test("an earlier claim whose item moves in after the purge goes at the next start", async () => {
  using f = recoveryFixture();
  const m = await claimedInTwo(f);
  await purgeOther(m);
  m.clock.ms += 1;
  // Past the time of the purge, this look for its claims is the last one.
  await m.settle();
  await m.readIssue({ ...KEPT, repositoryId: "other" }, { itemId: "23" });
  await m.settle();
  expect(claimed(f)).toEqual(LEFT);
  const { fence } = m.hub;
  await m.hub.stop();
  const next = helpersOf(
    await open(f, { expectedFence: fence, now: () => m.clock.ms }),
    m.clock,
  );
  using _next = next.hub;
  await next.settle();
  expect(claimed(f)).toEqual(["alpha"]);
});
