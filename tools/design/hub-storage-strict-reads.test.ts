// Scope: who may pass over a damaged record. Every shared reader is strict,
// so that a total, a kept index, a command and an offer end on it as they
// always did. Only the lists (Work, its snapshot, the active work and the
// Inbox) ask for a connection that passes over one, by its name.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { accountHealth } from "../../packages/hub/src/adapters/viewer/account-budgets.ts";
import {
  forLists,
  isForLists,
  type Queries,
} from "../../packages/hub/src/storage/connection.ts";
import { blockingControls } from "../../packages/hub/src/storage/controls-in-force.ts";
import {
  dashboardDeadline,
  dashboardUnfinishedWork,
} from "../../packages/hub/src/storage/dashboard-attention.ts";
import { feedOperations } from "../../packages/hub/src/storage/feed.ts";
import { managedPullRoster } from "../../packages/hub/src/storage/followup.ts";
import {
  linkedItemsOf,
  linkedWork,
} from "../../packages/hub/src/storage/linked-work.ts";
import { dayOf } from "../../packages/hub/src/storage/measurement/periods.ts";
import { wasDoneOutside } from "../../packages/hub/src/storage/outside-work.ts";
import { prepareItems } from "../../packages/hub/src/storage/prepare-items.ts";
import { publicationLinks } from "../../packages/hub/src/storage/publication-links.ts";
import {
  listedOpenings,
  managedPulls,
  managedPullsOf,
  openedByIndex,
  openedByWork,
  openedPullsIn,
  openedPullsInRange,
} from "../../packages/hub/src/storage/publication.ts";
import {
  changeReader,
  KEPT_CHANGES,
  keptChangeTimes,
} from "../../packages/hub/src/storage/source-change.ts";
import type { SourceItemRef } from "../../packages/hub/src/storage/source-model.ts";
import {
  readWorkGroups,
  workRecords,
} from "../../packages/hub/src/storage/work-groups.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/work-id.ts";
import { workItemOperations } from "../../packages/hub/src/storage/work-items.ts";
import { pickupPositions } from "../../packages/hub/src/storage/work-places.ts";
import {
  completeWorkRead,
  sliceWorkRead,
} from "../../packages/hub/src/storage/work-read-rows.ts";
import {
  access,
  BROKEN,
  change,
  type Damage,
  damage,
  type Fixture,
  hold,
  idOf,
  launch,
  NOW,
  opening,
  order,
  presence,
  pullOf,
  reads,
  SEEN,
  seedAll,
} from "./hub-damaged-work-fixture.ts";
import {
  journalTracker,
  openPull,
  settleLaunch,
} from "./hub-launch-fixture.ts";
import {
  ALPHA,
  BETA,
  type Delivery,
  deliveryOf,
  HOUR,
  lineOf,
  NOON,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { sha } from "./hub-storage-read-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

type Measured = Awaited<ReturnType<typeof startedHub>>;

/** An attempt that opens a pull request and ends. */
async function pickUp(
  m: Measured,
  nextLink: ReturnType<typeof journalTracker>,
  issue: Delivery,
  digit: string,
  startMs: number,
) {
  const on = issue.repositoryId === ALPHA.repositoryId ? ALPHA : BETA;
  m.clock.ms = startMs;
  await m.startAttempt(issue, 1, [on.issue]);
  await settleLaunch(m, nextLink, {
    workId: issue.workId,
    attempt: 1,
    leaseId: issue.leaseId,
    reservationId: digit.repeat(32),
    invocationId: `${digit.repeat(31)}0`,
    workflow: "pickup",
    startedAtMs: startMs,
    exitedAtMs: startMs + HOUR,
  });
  m.clock.ms = startMs + HOUR;
  const report = {
    runEvidence: runOf(`run:${digit}`),
    usage: {
      ...usageOf(lineOf({ inputTokens: 100, outputTokens: 10 })),
      modelCalls: 4,
    },
  };
  expect(
    await m.report(issue, {
      ...report,
      ...({ resultKind: "proposal", outcome: "proposed" } as object),
      patchDigest: `sha256:${digit.repeat(64)}`,
    }),
  ).toMatchObject({ ok: true });
  await openPull(m, nextLink, issue, {
    attempt: 1,
    number: 7,
    atMs: startMs + HOUR,
    digit,
  });
  expect(await m.report(issue, report)).toMatchObject({ ok: true });
}

for (const column of ["evidence", "target_body"] as const)
  test(`Health's totals end on a damaged ${column} and are right after its repair`, async () => {
    using f = recoveryFixture();
    const m = await startedHub(f);
    using hub = m.hub;
    const reader = await m.grantReader(
      ["owner/repository", "owner/other"],
      ["health.read", "work.read"],
    );
    const nextLink = journalTracker();
    await m.readPull(ALPHA);
    await m.readPull(BETA);
    const issue = deliveryOf("issue:forge:repository:10", "repository", "c");
    const other = deliveryOf("issue:forge:other:11", "other", "e");
    const median = async () => {
      const found = await hub.readViewer(m.clock.ms, (view, turn) =>
        sliceWorkRead(
          view.healthTotals(reader, {
            days: 7,
            lastDayMs: dayOf(m.clock.ms),
            median: true,
          }),
          turn,
        ),
      );
      if (!found.ok) throw new Error(`the totals were refused: ${found.code}`);
      return found.median;
    };
    await pickUp(m, nextLink, other, "8", NOON - 4 * HOUR);
    // The Hub keeps its index of opened pull requests from here on.
    await median();
    await pickUp(m, nextLink, issue, "7", NOON - 6 * HOUR);
    const [stored] = f.db
      .query(
        `SELECT ${column} AS body,reservation FROM effect WHERE work_id=? AND effect_kind='forge.write'`,
      )
      .all(issue.workId) as { body: string; reservation: string }[];
    if (!stored) throw new Error("no write opened the pull request");
    const put = (body: string) =>
      expect(
        f.db
          .query(`UPDATE effect SET ${column}=? WHERE reservation=?`)
          .run(body, stored.reservation).changes,
      ).toBe(1);
    put(BROKEN);
    const merged = (atMs: number, digit: string) => ({
      state: "merged" as const,
      landed: {
        eventId: "merge",
        revision: 1,
        occurredAtMs: atMs,
        beforeSha: sha("b"),
        afterSha: sha(digit),
      },
    });
    m.clock.ms = NOON;
    await m.readPull(ALPHA, merged(NOON, "e")).catch(() => undefined);
    await m.readPull(BETA, merged(NOON + HOUR, "d")).catch(() => undefined);
    m.clock.ms = NOON + 3 * HOUR;
    // Twice, so that the first try has kept nothing either.
    await expect(median()).rejects.toMatchObject({ code: "storage-error" });
    await expect(median()).rejects.toMatchObject({ code: "storage-error" });
    put(stored.body);
    expect(await median()).toEqual({
      kind: "measured",
      medianMs: 5.5 * HOUR,
      count: 2,
      missing: 0,
    });
  }, 60_000);

const scope = [SEEN.repositoryId];
const refOf = (workId: string) => sourceItemOf(workId) as SourceItemRef;
const rowsOf = (db: Queries) =>
  function* <Row>(query: Parameters<Queries["all"]>[0]) {
    yield* db.all<Row>(query);
  };
const feedOf = (db: Queries, lists?: Queries) =>
  feedOperations(
    db,
    (() => {
      throw new Error("nothing is kept here");
    }) as never,
    undefined,
    lists,
  );
const proof = [opening("evidence"), idOf(2)] as const;
const held = [hold, idOf(4)] as const;
const queued = [order, idOf(4)] as const;

/** Each shared reader, a record it needs, and how it is asked. */
const shared: Record<
  string,
  readonly [Damage, string, (db: Queries) => unknown]
> = {
  openedByWork: [...proof, (db: Queries) => openedByWork(db, [idOf(2)])],
  managedPullsOf: [...proof, (db: Queries) => managedPullsOf(db, [pullOf(71)])],
  managedPulls: [
    ...proof,
    (db: Queries) => managedPulls(db, refOf(pullOf(71))),
  ],
  managedPullRoster: [
    ...proof,
    (db: Queries) => {
      // The roster reads the pull requests of the repositories the Hub follows.
      db.run(
        `INSERT INTO partition_head VALUES ('repo:["github.com","${SEEN.repositoryId}"]','repo',0,NULL,NULL) ON CONFLICT DO NOTHING` as never,
      );
      return managedPullRoster(db, scope, NOW);
    },
  ],
  listedOpenings: [...proof, (db: Queries) => listedOpenings(db, [idOf(2)])],
  publicationLinks: [
    ...proof,
    (db: Queries) =>
      completeWorkRead(
        publicationLinks(rowsOf(db), [pullOf(71)], isForLists(db)),
      ),
  ],
  wasDoneOutside: [
    opening("target_body"),
    idOf(2),
    (db: Queries) => {
      db.run(
        "UPDATE effect SET status='possibly-sent' WHERE reservation='open-72'" as never,
      );
      return wasDoneOutside(db, "repo:other", [], "branch");
    },
  ],
  blockingControls: [
    ...held,
    (db: Queries) => blockingControls(db, idOf(1), idOf(1), NOW),
  ],
  "workRecords, a hold": [...held, (db: Queries) => workRecords(db, NOW, [])],
  "workRecords, an order": [
    ...queued,
    (db: Queries) => workRecords(db, NOW, []),
  ],
  pickupPositions: [...queued, (db: Queries) => pickupPositions(db)],
  "readWorkGroups, who an issue was given to": [
    (item: string) => [
      "UPDATE source_item SET family_revision=? WHERE p='tracker:other.test' AND item=?",
      item,
    ],
    '["1001","9"]',
    (db: Queries) => {
      // Before a tracker's own user IDs were kept, only the event has one.
      for (const text of [
        `INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,family_revision,evidence_rev,title,presence,assignee)
          VALUES ('tracker:other.test','["1001","9"]','issue','open','1001','9','{"assignee":{"revision":1}}',1,'Nine','{}','Ann')`,
        `INSERT INTO observation(p,source,event_id,revision,binding,observed_ms,coverage,details)
          VALUES ('tracker:other.test','tracker','trusted:["1001","9"]',1,'["1001","9"]',1,'complete','{"observation":{"assigneeId":"ann"}}')`,
      ])
        db.run(`${text} ON CONFLICT DO NOTHING` as never);
      return completeWorkRead(
        readWorkGroups(db, rowsOf(db), NOW, scope, scope, {
          principalId: "viewer",
          identities: [{ source: "other.test", id: "ann" }] as never,
          everyone: false,
          repositoryNames: new Map([[SEEN.repositoryId, SEEN.repoId]]),
        }),
      );
    },
  ],
  "dashboardUnfinishedWork, an order": [
    ...queued,
    (db: Queries) => dashboardUnfinishedWork(db, scope, NOW),
  ],
  "dashboardUnfinishedWork, an opening": [
    ...proof,
    (db: Queries) => dashboardUnfinishedWork(db, scope, NOW),
  ],
  dashboardDeadline: [...held, (db: Queries) => dashboardDeadline(db, NOW)],
  linkedWork: [
    presence,
    idOf(1),
    (db: Queries) => {
      const managed = completeWorkRead(
        publicationLinks(rowsOf(db), [pullOf(71)], isForLists(db)),
      );
      return completeWorkRead(
        linkedWork(
          rowsOf(db),
          [{ workId: pullOf(71), ...refOf(pullOf(71)) }],
          managed ?? new Map(),
          scope,
          isForLists(db),
        ),
      );
    },
  ],
  linkedItemsOf: [
    presence,
    idOf(1),
    (db: Queries) => linkedItemsOf(db, refOf(pullOf(71)), scope),
  ],
  prepareItems: [
    launch("evidence", 2),
    idOf(1),
    (db: Queries) =>
      completeWorkRead(prepareItems(db, [pullOf(71), pullOf(72)])),
  ],
  changeReader: [
    change,
    idOf(4),
    (db: Queries) =>
      completeWorkRead(
        changeReader(
          db,
          undefined,
          [3, 4, 5].map((n) => {
            const { partition: p, item } = refOf(idOf(n));
            return { p, item };
          }),
        ),
      ),
  ],
  workItemOperations: [
    launch("evidence", 2),
    idOf(2),
    (db: Queries) => workItemOperations(db, () => NOW).openWorkItems(scope, 50),
  ],
};

const plainOf = ({ db }: Fixture): Queries => {
  const own = drizzle(db);
  return { all: (query) => own.all(query), run: (query) => own.run(query) };
};
const pinnedOf = (f: Fixture): Queries => ({
  ...plainOf(f),
  pinned: new Map([[KEPT_CHANGES, keptChangeTimes()]]),
});

for (const [name, [kind, id, ask]] of Object.entries(shared))
  test(`${name}: damage ends the read for everybody but a list`, () => {
    using f = recoveryFixture();
    seedAll(f);
    // Without damage both answer.
    ask(pinnedOf(f));
    damage(f, id, kind);
    expect(() => ask(pinnedOf(f))).toThrow();
    // A list never fills the pins of a strict read, nor the other way round.
    expect(() => ask(forLists(pinnedOf(f), () => undefined))).not.toThrow();
  });

test("the readers that Health keeps and that commands ask are strict on every connection", () => {
  using f = recoveryFixture();
  seedAll(f);
  damage(f, ...([idOf(2), opening("evidence")] as const));
  for (const db of [pinnedOf(f), forLists(pinnedOf(f), () => undefined)]) {
    expect(() => openedByIndex(db, [idOf(2)])).toThrow();
    expect(() => openedPullsInRange(db, 0, 1_000_000)).toThrow();
    expect(() => openedPullsIn(db, "github.com", SEEN.repositoryId)).toThrow();
  }
});

test("one Hub answers its lists and refuses the same record to all others", async () => {
  using f = recoveryFixture();
  seedAll(f);
  const lists = forLists(pinnedOf(f), () => undefined);
  damage(f, idOf(4), hold);
  const work = workItemOperations(plainOf(f), () => NOW, undefined, undefined, {
    db: lists,
  });
  expect(work.listedItem(idOf(4), scope)?.unreadable).toBe(true);
  expect(work.openWorkItems(scope, 50).items).toHaveLength(10);
  expect(() => work.workItem(idOf(4), scope)).toThrow();
  // The Push worker decides on what a lapse changed; the Work page shows it.
  const feed = feedOf(plainOf(f), lists);
  expect(() => feed.changedWorkSince(0, 10, NOW - 9, NOW)).toThrow();
  expect(
    feed.feedChanges({ serial: 0, atMs: NOW - 9 }, NOW, scope),
  ).toBeDefined();
  damage(f, idOf(4), hold, '{"args":{}}');
  // A peer of a pull request may close with its merge.
  damage(f, idOf(1), presence);
  const { item } = work.listedItem(pullOf(71), scope) ?? {};
  if (!item) throw new Error("no pull request 71");
  expect(work.listedLinks(item, scope).published).toEqual([]);
  expect(() => work.linkedItems(item, scope)).toThrow();
  // Whether it is in a repository is known beside any damage, for the counts.
  expect(work.isWorkIn(idOf(1), scope)).toBe(true);
  expect(work.isWorkIn(idOf(1), ["1002"])).toBe(false);
  using hub = await open(f, { now: () => NOW });
  await hub.readViewer(NOW, async (view) => {
    expect(view.listedItem(idOf(1), scope)?.unreadable).toBe(true);
    // The strict readers of the same view have pins of their own.
    expect(view.listedItem(pullOf(71), scope)?.unreadable).toBeUndefined();
  });
});

test("the review rounds beside a list are left out when they can't be counted", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using hub = m.hub;
  const reader = await m.grantReader(["owner/repository"]);
  await m.readPull(ALPHA);
  await hub.readViewer(m.clock.ms, async (view) => {
    expect(view.rowRounds(reader, ["pull:forge:repository:7"])).toBeDefined();
  });
  f.db
    .query(
      "UPDATE effect SET effect_kind='forge.write',status='confirmed-applied',evidence=? WHERE work_id=?",
    )
    .run(BROKEN, ALPHA.workId);
  const stored = f.db
    .query("SELECT count(*) AS n FROM effect WHERE evidence=?")
    .get(BROKEN) as { n: bigint };
  if (!Number(stored.n))
    f.db
      .query(
        "INSERT INTO effect VALUES ('work','open-7',?,1,?,'forge.write','{\"action\":\"pr-open\"}','digest',1,'confirmed-applied',?,1)",
      )
      .run(ALPHA.workId, "7".repeat(32), BROKEN);
  await hub.readViewer(m.clock.ms, async (view) => {
    expect(() => view.rowRounds(reader, ["pull:forge:repository:7"])).toThrow();
    // The same view goes on at the same position.
    expect(view.isWorkIn(ALPHA.workId, ["repository"])).toBeBoolean();
    expect(view.openWorkItems(["repository"], 50).items.length).toBeGreaterThan(
      0,
    );
  });
});

test("the number of items that wait for an account is of all of them or not told", async () => {
  using f = recoveryFixture();
  seedAll(f);
  f.db.exec("UPDATE attempt SET terminal='failed'");
  f.db.exec("UPDATE control_request SET disposition='superseded'");
  using hub = await open(f, { now: () => NOW });
  const host = "d".repeat(32);
  const told = () =>
    accountHealth(
      {
        accountReports: () => [
          {
            hostId: host,
            reportedAtMs: NOW,
            accounts: [],
            waits: [1, 2, 3].map((n) => ({
              workId: idOf(n),
              untilMs: NOW + 9_000,
            })),
            blockedUntilMs: undefined,
          },
        ],
        workItem: hub.workItem,
        pendingOfferHosts: () => [host],
        enrollments: () => [],
        evaluatedCapacityWaits: () => [],
      } as unknown as Parameters<typeof accountHealth>[0],
      access as never,
      [SEEN],
      false,
      NOW,
    );
  expect(told()).toMatchObject({ capacityWait: { items: 3 } });
  expect(told().degradedSources).toBeUndefined();
  damage(f, idOf(2), launch("evidence", 2));
  expect(told()).toEqual({ degradedSources: ["work:unreadable-record"] });
});

test("the active work is right at the next read after a repair that no decision tells of", async () => {
  using f = recoveryFixture();
  seedAll(f);
  using hub = await open(f, { now: () => NOW });
  const { page } = reads(hub);
  const healthy = (await page(true)).items;
  const stored = f.db
    .query("SELECT evidence FROM effect WHERE reservation='open-72'")
    .get() as { evidence: string };
  using g = recoveryFixture();
  seedAll(g);
  damage(g, idOf(2), opening("evidence"));
  using other = await open(g, { now: () => NOW });
  const pageOf = reads(other).page;
  const ids = (rows: typeof healthy) => rows.map(({ workId }) => workId).sort();
  expect((await pageOf(true)).items).not.toEqual(healthy);
  damage(g, idOf(2), opening("evidence"), stored.evidence);
  const { items } = await pageOf(true);
  expect(ids(items)).toEqual(ids(healthy));
  expect(items).toEqual(healthy);
});

/** By name, the files that ask it. A new one fails the test below until it is
 * written here, which is the place to say whether it may show a list. */
const SOURCES = join(import.meta.dir, "../../packages/hub/src");
const sources = readdirSync(SOURCES, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts") && !file.includes(".test."))
  .sort()
  .map((file) => {
    const lines = readFileSync(join(SOURCES, file), "utf8").split("\n");
    const code = lines.filter((line) => !/^\s*(\/\/|\/?\*)/.test(line));
    return [file, code.join("\n")] as const;
  });
const askers = (name: string) =>
  sources
    .filter(([, code]) =>
      new RegExp(`(?<!function\\*? )\\b${name}\\(|[.]${name}\\b`).test(code),
    )
    .map(([file]) => file);

const LISTS: Record<string, string[]> = {
  forLists: ["storage/account-use-reader.ts", "storage/viewer-read.ts"],
  passOver: [
    "storage/damaged-work.ts",
    "storage/prepare-items.ts",
    "storage/source-change.ts",
  ],
  listedItem: [
    "adapters/viewer/dashboard-roster.ts",
    "adapters/viewer/feed-read-slices.ts",
    "adapters/viewer/inbox-items.ts",
    "adapters/viewer/recovered-feed.ts",
    "storage/work-items.ts",
  ],
  listedLinks: ["adapters/viewer/work-rows.ts"],
  listedOpenings: ["storage/dashboard-attention.ts"],
  openWorkItems: [
    "adapters/viewer/recovered-feed.ts",
    "adapters/viewer/recovered-work-list.ts",
    "storage/work-items.ts",
  ],
  prepareWorkItems: ["storage/viewer-read.ts", "storage/work-items.ts"],
  scanWork: [
    "adapters/viewer/recovered-work-list.ts",
    "adapters/viewer/work-snapshot.ts",
    "storage/snapshot-work.ts",
  ],
  prepareItems: ["storage/prepare-items.ts", "storage/work-items.ts"],
  prepareFrom: [
    "adapters/viewer/dashboard-roster.ts",
    "adapters/viewer/inbox-items.ts",
    "storage/viewer-read.ts",
  ],
  dashboardGroups: [
    "adapters/viewer/dashboard-state.ts",
    "storage/work-items.ts",
  ],
  dashboardUnfinishedWork: [
    "adapters/viewer/inbox-items.ts",
    "storage/feed.ts",
  ],
  dashboardDeadline: ["adapters/viewer/dashboard-state.ts", "storage/feed.ts"],
  feedChanges: ["adapters/viewer/recovered-feed.ts", "storage/feed.ts"],
  feedChangesInSlices: [
    "adapters/viewer/dashboard-state.ts",
    "adapters/viewer/feed-read-slices.ts",
    "storage/feed.ts",
  ],
};
const SHARED: Record<string, string[]> = {
  workItem: [
    "adapters/viewer/account-budgets.ts",
    "adapters/viewer/recovered-work-projection.ts",
    "program/pull-offers.ts",
    "push/delivery.ts",
    "push/seed.ts",
    "storage/merge-pulls.ts",
    "storage/work-items.ts",
    "viewer/work-diff.ts",
  ],
  isWorkIn: [
    "adapters/viewer/feed-health.ts",
    "adapters/viewer/host-capacity.ts",
    "storage/work-items.ts",
  ],
  linkedItems: [
    "adapters/viewer/recovered-work-projection.ts",
    "storage/merge-pulls.ts",
    "storage/work-items.ts",
  ],
  openedByIndex: ["storage/measurement/cycle-times.ts"],
  openedPullsInRange: ["storage/measurement/cycle-times.ts"],
  openedByWork: [
    "storage/measurement/cycle-upkeep.ts",
    "storage/measurement/run-records.ts",
    "storage/prepare-items.ts",
  ],
  managedPullsOf: ["storage/measurement/row-rounds.ts"],
  managedPulls: [
    "adapters/viewer/dashboard-state.ts",
    "adapters/viewer/inbox-items.ts",
    "storage/dashboard-attention.ts",
    "storage/feed.ts",
    "storage/followup-offers.ts",
    "storage/followup.ts",
    "storage/gc-candidates.ts",
    "storage/linked-work.ts",
    "storage/measurement/rounds.ts",
    "storage/merge-pulls.ts",
    "storage/retry-pulls.ts",
    "storage/retry.ts",
    "storage/work-publication.ts",
  ],
  openedPullsIn: [
    "push/delivery-state.ts",
    "storage/followup-offers.ts",
    "storage/work-items.ts",
  ],
  managedPullRoster: ["storage/dashboard-attention.ts"],
  opensPull: [
    "storage/controls-in-force.ts",
    "storage/drive-rounds.ts",
    "storage/host-load.ts",
    "storage/publication.ts",
    "storage/take-over-pull.ts",
  ],
  openingRows: [
    "storage/controls-in-force.ts",
    "storage/publication.ts",
    "storage/take-over-pull.ts",
  ],
  openingsIn: ["storage/followup.ts", "storage/publication.ts"],
  blockingControls: [
    "storage/asked-retries.ts",
    "storage/control.ts",
    "storage/drive-rounds.ts",
    "storage/edited-issue.ts",
    "storage/followup.ts",
    "storage/gc-candidates.ts",
    "storage/lapse.ts",
    "storage/lease.ts",
    "storage/offers.ts",
    "storage/one-more-round.ts",
    "storage/publication-decisions.ts",
    "storage/ready-since.ts",
    "storage/take-over-pull.ts",
    "storage/work-items.ts",
    "storage/work.ts",
  ],
  controlInForce: [
    "storage/controls-in-force.ts",
    "storage/dashboard-attention.ts",
    "storage/feed.ts",
    "storage/pickups.ts",
    "storage/work-groups.ts",
  ],
  workRecords: ["storage/work-groups.ts"],
  readWorkGroups: ["storage/work-items.ts"],
  pickupPositions: ["storage/work-items.ts"],
  publicationLinks: ["storage/work-groups.ts", "storage/work-items.ts"],
  linkedWork: ["storage/work-groups.ts", "storage/work-items.ts"],
  linkedItemsOf: ["storage/work-items.ts"],
  wasDoneOutside: ["storage/work-publication.ts"],
  changeReader: ["storage/prepare-items.ts", "storage/work-items.ts"],
  changedWorkSince: ["push/delivery-state.ts"],
  rowRounds: ["viewer/work-rounds.ts"],
  healthTotals: ["viewer/health-totals.ts"],
  deliveredUsage: ["viewer/delivered-usage.ts"],
};

test("only the lists can ask to pass over a damaged record", () => {
  expect(Object.keys(LISTS).map((name) => [name, askers(name)])).toEqual(
    Object.entries(LISTS),
  );
  // Within a read, that connection goes to the feed and the lists alone.
  const at = (file: string) =>
    sources.find(([name]) => name === file)?.[1].match(/\blists\b/g)?.length;
  expect(at("storage/viewer-read.ts")).toBe(3);
  expect(at("storage/account-use-reader.ts")).toBe(4);
});

test("each caller of a shared reader is known, and is strict unless it is given the lists' connection", () => {
  expect(Object.keys(SHARED).map((name) => [name, askers(name)])).toEqual(
    Object.entries(SHARED),
  );
});
