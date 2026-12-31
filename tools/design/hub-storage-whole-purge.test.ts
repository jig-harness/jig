// A purge of one repository, looked for in every column of every table: nothing
// that the Hub keeps for its measurements names the repository, its work, its
// threads or its models any more, and the repository beside it loses nothing.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { migrations } from "../../packages/hub/src/storage/schema.ts";
import type { TrustedReadCommit } from "../../packages/hub/src/storage/index.ts";
import { put } from "./hub-kept-removal-fixture.ts";
import { counts, purge, reopened, say } from "./hub-kept-runs-fixture.ts";
import {
  ALPHA,
  BETA,
  claimOf,
  confirmedOf,
  DAY,
  type Delivery,
  deliveryOf,
  digest,
  type MeasuredHub,
  NOON,
  runOf,
  startedHub,
} from "./hub-measurement-fixture.ts";
import { digestOf } from "./hub-review-answers-fixture.ts";
import { accepted, databaseAt } from "./hub-storage-fixture.ts";
import { pullRead, readCommit, sha } from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  imagesOf,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

type Database = Pick<Fixture, "db">;

/** Every name of the purged repository's holds this word, and no other does. */
const WORD = "zq7";
const GONE = "gone-zq7";
const own = (workId: string, digit: string): Delivery =>
  deliveryOf(`${workId}-zq7`, GONE, digit);
const PULL = own("pull", "1");
const ISSUE = own("issue", "2");
const MOVED = own("moved", "3");
const DAMAGED = own("damaged", "4");
const SHARED = own("shared", "5");
const OLD = own("old", "6");
const WAITED = own("waited", "7");
const WAITS = own("waits", "8");
const THREADS = ["thread-a-zq7", "thread-b-zq7"];

/** Every table of the Hub, as its schema's steps make them. */
const TABLES = [
  ...new Set(
    migrations
      .flatMap((step) => [...step.matchAll(/^CREATE TABLE (\w+)/gm)])
      .map(([, name]) => name ?? ""),
  ),
];

/** Everything in which this word can stand: by table, the rows as text. */
const rowsWith = ({ db }: Database, words: readonly string[]) =>
  TABLES.flatMap((table) =>
    db
      .query<Record<string, unknown>, []>(`SELECT * FROM "${table}"`)
      .all()
      .map(({ rowid: _, ...row }) => JSON.stringify(row))
      .filter((text) => words.some((word) => text.includes(word)))
      .map((text) => ({ table, text })),
  );
const placesOf = (f: Database, words: readonly string[]) => [
  ...new Set(rowsWith(f, words).map(({ table }) => table)),
];

/** What stands for the repository's things where the Hub keeps only digests. */
const THREAD_MARKS = THREADS.map((id) =>
  digestOf("thread", PULL.pull.partition, id),
);
const marks = [
  ...THREAD_MARKS,
  ...THREAD_MARKS.map((thread) =>
    digestOf(
      "pull",
      PULL.pull.partition,
      JSON.stringify([PULL.pull.target, thread]),
    ),
  ),
  digestOf("version", PULL.pull.partition, sha("a")),
];

/** The tables of the Hub's own work, which a purge of measurements leaves. */
const KEPT_FAMILIES =
  /"family":"(claim-facts|run-record|review-answers|ended-wait|place-wait|host-packages)"/;

const threadsRead = async (m: MeasuredHub, atMs: number) => {
  const commit: Partial<TrustedReadCommit> = {
    sourceUpdatedAtMs: atMs,
    reviewThreads: THREADS.map((threadId) => ({
      threadId,
      resolved: false,
      raisedBy: "person",
      comments: [
        {
          commentId: `comment-${threadId}`,
          author: "login-zq7",
          createdAtMs: NOON,
          headSha: sha("a"),
        },
      ],
    })),
  };
  const { hub } = m;
  expect(
    await hub.recordTrustedRead(
      readCommit(
        m.hub.captureSourceTarget(PULL.pull),
        [
          {
            ...pullRead({ repo: PULL.repo, observedAtMs: atMs }),
            repositoryId: GONE,
          },
        ],
        commit,
      ),
    ),
  ).toEqual(accepted);
  for (;;) {
    const position = hub.nextSourceInvalidation(PULL.pull.partition);
    if (!position) return;
    expect(await hub.applySourceInvalidation(position)).toEqual(accepted);
    expect(await hub.confirmSourceInvalidation(position, atMs)).toEqual(
      accepted,
    );
  }
};

const everything = (work: Delivery, model: string) => ({
  usage: counts({ model }),
  runEvidence: runOf(`run:${work.leaseId}`, {
    charges: [claimOf(`charge-${work.workId}`)],
  }),
  learningSignals: [
    {
      signalId: `signal-${work.workId}`,
      category: "gate" as const,
      targetRef: `packages/${work.workId}`,
      summaryDigest: digest("6"),
    },
  ],
});

const readIssue = (m: MeasuredHub, work: Delivery, repositoryId = GONE) =>
  m.readIssue(
    { ...work, repositoryId },
    {
      itemId: work.workId,
      state: "closed",
      closedAtMs: m.clock.ms,
      deliveryHistory: {
        coverage: "complete",
        events: [
          {
            eventId: `event-${work.workId}`,
            revision: 1,
            occurredAtMs: NOON,
            eventKind: "workflow",
            state: "Todo",
          },
        ],
      },
    },
  );

/** An issue that waits for a host here, and goes on once it has moved. */
async function waitsAndMoves(m: MeasuredHub, work: Delivery) {
  await readIssue(m, work);
  await m.hub.keepPlaceWaits("rounds", {
    waiting: [`issue:tracker:team:${work.workId}`],
    paused: [],
  });
  await readIssue(m, work, "other");
}

/** Fill the repository with every kind of record. */
async function filled(f: Fixture) {
  const config = { ...f.config, reviewDigest: digestOf };
  const m = await startedHub({ ...f, config });
  expect(await m.hub.addPartition(PULL.pull.partition)).toEqual(accepted);
  await threadsRead(m, NOON);
  for (const work of [ISSUE, MOVED, DAMAGED, SHARED, OLD])
    await readIssue(m, work);
  await readIssue(m, BETA, "other");
  await m.startAttempt(PULL, 1, [PULL.pull]);
  f.db.run(
    `UPDATE offer SET payload=json_set(payload,'$.round',json(?)) WHERE work_id=?`,
    [
      JSON.stringify({
        task: "review.respond",
        repo: PULL.repo,
        prNumber: 7,
        branch: "change-zq7",
        headSha: sha("a"),
        baseSha: sha("c"),
        points: THREADS.map((id) => ({ id, revision: 1 })),
        checks: [],
      }),
      PULL.workId,
    ],
  );
  for (const work of [ISSUE, MOVED, DAMAGED, OLD])
    await m.startAttempt(work, 1, [work.issue]);
  await m.startAttempt(SHARED, 1, [SHARED.issue, BETA.issue]);
  const reviewAnswers = THREADS.map((threadId) => ({
    threadId,
    answer: "fixed" as const,
  }));
  await say(m, { resultKind: "proposal", reviewAnswers }, PULL);
  for (const work of [PULL, ISSUE, MOVED, DAMAGED, SHARED])
    await say(m, everything(work, "model-zq7"), work);
  for (const work of [ISSUE, SHARED])
    expect(
      await m.hub.confirmCharge(
        confirmedOf(work, claimOf(`charge-${work.workId}`)),
      ),
    ).toEqual(accepted);
  await say(m, everything(BETA, "model-other"), BETA);
  await say(m, everything(ALPHA, "model-alpha"), ALPHA);
  const wait = (binding: string, p: string, entity: string) => ({
    family: "ended-wait",
    entity,
    p,
    binding: `["${binding}"]`,
    atMs: NOON,
  });
  put(f, [
    wait(GONE, "work", PULL.workId),
    wait(GONE, PULL.pull.partition, '["pull",7]'),
    wait("other", BETA.pull.partition, '["pull",7]'),
    {
      family: "host-packages",
      p: "directory",
      entity: runner.hostId,
      binding: "retired-zq7",
      atMs: NOON,
    },
  ]);
  f.db.run(
    `UPDATE event_record SET body='{"hostPackages":1,"version":1}'
      WHERE family='claim-facts' AND entity=?`,
    [ISSUE.workId],
  );
  await waitsAndMoves(m, WAITED);
  // The issue now belongs to the repository beside it.
  await readIssue(m, MOVED, "other");
  f.db.run("UPDATE offer SET payload='{\"zq7' WHERE work_id=?", [
    DAMAGED.workId,
  ]);
  return m;
}

const MEASURED = [
  "token_line",
  "applied_bundle",
  "learning_signal",
  "charge",
  "period_summary",
  "trimmed_evidence",
];

/** What the measurements hold of these words. */
const measuredOf = (f: Database, words: readonly string[]) =>
  rowsWith(f, words).filter(({ table, text }) =>
    table === "event_record"
      ? KEPT_FAMILIES.test(text)
      : MEASURED.includes(table),
  );

/** The tables that say where the Hub's work stands, or that a purge is on. They
 * go on naming the repository, for a purge of measurements is none of the work. */
const OPERATIONAL = [
  "applied_purge",
  "attempt",
  "attempt_recovery",
  "event_record",
  "exclusive_target",
  "head_change",
  "invalidation",
  "measurement_erasure",
  "measurement_progress",
  "observation",
  "offer",
  "partition_head",
  "replay",
  "source_fence",
  "source_item",
  "stream_delta",
  "work_input",
  "work_order",
];
const WORDS = [WORD, ...marks];

/** Nothing measured names the repository, and the work is all that does. */
function expectPurged(f: Database) {
  expect(measuredOf(f, WORDS)).toEqual([]);
  expect(placesOf(f, WORDS).filter((t) => !OPERATIONAL.includes(t))).toEqual(
    [],
  );
  expect(placesOf(f, [...marks, "model-zq7", "login-zq7"])).toEqual([]);
  // The rounds that the Hub offered name the threads they were to answer.
  expect(placesOf(f, THREADS)).toEqual(["offer"]);
  // What is left of its reads says where its pull requests and issues stand, and
  // the history is of the issue that now belongs to the repository beside it.
  const left = rowsWith(f, WORDS);
  for (const { text } of left.filter(({ table }) => table === "observation"))
    expect(text).toMatch(/"event_id":"trusted:|event-(moved|waited|waits)-zq7/);
  for (const { text } of left.filter(({ table }) => table === "event_record"))
    expect(text).toMatch(/"family":"(trusted-confirmation|attempt-contact)"/);
}

test("after a purge no measurement names the repository, whatever comes next", async () => {
  using f = recoveryFixture();
  const m = await filled(f);
  // The day's totals are stored and the month's are not.
  m.clock.ms += 2 * DAY;
  await m.settle();
  // Upkeep has ended one wait for a host, and another one stands.
  await waitsAndMoves(m, WAITS);
  // Every kind is there, or the search below would find nothing for that reason.
  const had = measuredOf(f, WORDS);
  for (const table of [
    "token_line",
    "learning_signal",
    "charge",
    "period_summary",
  ])
    expect(had.map((row) => row.table)).toContain(table);
  for (const family of [
    "claim-facts",
    "run-record",
    "review-answers",
    "ended-wait",
    "place-wait",
    "host-packages",
  ])
    expect(had.map(({ text }) => text).join()).toContain(
      `"family":"${family}"`,
    );
  expect(
    had.filter(
      ({ text }) =>
        text.includes(WAITED.workId) && text.includes('\\"other\\"'),
    ),
  ).toContainEqual(expect.objectContaining({ table: "event_record" }));
  for (const id of [...marks, "model-zq7"])
    expect(had.map(({ text }) => text).join()).toContain(id);

  const besideOf = (db: Database) =>
    measuredOf(db, ['"other', '\\"other', "beta", "alpha"]).filter(
      ({ text }) => !text.includes(WORD),
    );
  const beside = besideOf(f);
  const before = join(f.dir, "before-purge.sqlite");
  f.db.query("VACUUM INTO ?").run(before);

  // While the wait still speaks, so it is the purge that ends it.
  await purge(m, GONE, 60_000);
  expectPurged(f);
  // The repository beside it has all that it had, and a word that the day in
  // which it shared work is not whole.
  const others = besideOf(f);
  expect(others).toEqual(expect.arrayContaining(beside));
  const added = others.filter(
    ({ text }) => !beside.some((row) => row.text === text),
  );
  // One word for each measure that it was in.
  expect(added.length).toBeGreaterThan(1);
  for (const { text } of added) expect(text).toContain('"measure":"purged"');

  const next = await reopened(f, m);
  await next.settle();
  expectPurged(f);
  const old = await reopened(f, next, before);
  await old.settle();
  using copy = databaseAt(before, { readonly: true });
  expectPurged({ db: copy });
  expect(besideOf({ db: copy })).toEqual(expect.arrayContaining(beside));
  const { fence } = old.hub;
  await old.hub.stop();
  // The recovery log still has the images of the rows. Nothing takes them out.
  expect(await imagesOf(f, fence, "work", ["model-zq7"])).not.toEqual([]);
});
