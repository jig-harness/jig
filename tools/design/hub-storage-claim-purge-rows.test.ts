// Claim rows are checked at purge and after restart, including damaged rows.
import { expect, test } from "bun:test";
import { claimed, issueOf, rows } from "./hub-claim-facts-fixture.ts";
import {
  ALPHA,
  BETA,
  HOUR,
  helpersOf,
  type MeasuredHub,
  NOON,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { onPostgres } from "./hub-storage-fixture.ts";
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
