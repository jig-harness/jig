// Scope: the facts a list reads for many items at once give the same items as
// reading each one by itself. The rows are drawn at random, so items meet
// combinations of records that nobody thought of.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { blockingControls } from "../../packages/hub/src/storage/controls-in-force.ts";
import { itemFacts } from "../../packages/hub/src/storage/item-facts.ts";
import {
  answeredPoints,
  managedPullsOf,
} from "../../packages/hub/src/storage/publication.ts";
import { readMergeWish } from "../../packages/hub/src/storage/merge-wish-rows.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import { lastSourceIneligibleAt } from "../../packages/hub/src/storage/repo-hold-labels.ts";
import { completeWorkRead } from "../../packages/hub/src/storage/work-read-rows.ts";
import { scanWork } from "../../packages/hub/src/storage/viewer-read.ts";
import {
  type WorkItem,
  workItemOperations,
} from "../../packages/hub/src/storage/work-items.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { openWork, storeWork } from "./hub-work-fixture.ts";

const NOW = 1_900_000_000_000;
const HOST = "d".repeat(32);
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REPOS = ["1001", "1002"];
const PULLS = 30;
const ISSUES = 30;
const partitionOf = (repo: string) => `repo:["github.com","${repo}"]`;

function draws(seed: number) {
  let state = seed;
  const below = (limit: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * limit);
  };
  return {
    below,
    chance: (one: number) => below(one) === 0,
    of: <T>(values: readonly T[]) => values[below(values.length)] as T,
  };
}

/** Pull requests and issues in two repositories, with every kind of record
 * that loading an item reads. */
function seedRecords(hub: TestHub, seed: number) {
  const { below, chance, of } = draws(seed);
  const pulls = REPOS.flatMap((repo) =>
    Array.from({ length: PULLS }, (_, n) => ({
      p: partitionOf(repo),
      item: `["pull",${100 + n}]`,
      repo,
      number: 100 + n,
      id: `pull:github.com:${repo}:${100 + n}`,
    })),
  );
  const issues = REPOS.flatMap((repo) =>
    Array.from({ length: ISSUES }, (_, n) => ({
      p: "tracker:github.com",
      item: `["${repo}","${200 + n}"]`,
      repo,
      number: 200 + n,
      id: `issue:github.com:${repo}:${200 + n}`,
    })),
  );
  const all = [...pulls, ...issues];
  storeWork(hub, (db) => {
    db.exec("PRAGMA wal_autocheckpoint=0");
    const event = (
      { p, item }: { p: string; item: string },
      family: string,
      body: object,
      binding = item,
      atMs = NOW - below(900_000),
    ) =>
      db.run(
        `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
          VALUES (?1,?2,?3,(SELECT COALESCE(MAX(revision),0)+1 FROM event_record
            WHERE p=?1 AND family=?2 AND entity=?3),?4,?5,?6)`,
        [
          p,
          family,
          item,
          binding,
          atMs,
          JSON.stringify({ version: 1, ...body }),
        ],
      );
    const generation = Number(
      db
        .query<{ generation: number }, []>(
          "SELECT generation FROM instance_root",
        )
        .get()?.generation,
    );
    const trusted = { revision: 1, trust: "trusted", coverage: "complete" };
    for (const [index, item] of all.entries()) {
      const isPull = item.id.startsWith("pull:");
      const state = of(
        isPull
          ? ["open", "open", "open", "merged", "closed"]
          : ["open", "closed"],
      );
      db.run(
        `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,issue_key,
          family_revision,evidence_rev,title,presence,head_sha,base_sha,closed_ms,workflow,
          approval_base_ref,forge_decision,approval_rev,approval_observed_ms,readiness_expires)
          VALUES (?,?,?,?,?,?,?,?,?,?,'{}',?,?,?,?,?,?,1,1,?)`,
        [
          item.p,
          item.item,
          isPull ? "pull" : "issue",
          state,
          item.repo,
          isPull ? item.number : null,
          isPull ? null : String(item.number),
          JSON.stringify({
            approvalEvidence: trusted,
            comparison: trusted,
            pullLabels: trusted,
          }),
          index + 100,
          `Item ${index}`,
          isPull ? HEAD : null,
          isPull ? BASE : null,
          state === "open" ? null : NOW - 1_000,
          isPull ? null : of(["backlogged", "started"]),
          isPull ? of(["main", "main", "next"]) : null,
          isPull ? "none" : null,
          isPull ? NOW + 600_000 : null,
        ],
      );
      for (let n = below(3); n > 0; n--)
        event(item, of(["trusted-confirmation", "connector-hint"]), {
          sourceUpdatedAtMs: chance(4) ? 0 : NOW - below(1_000_000),
        });
      if (chance(3))
        db.run("INSERT OR IGNORE INTO item_facet VALUES (?,?,?,?)", [
          item.p,
          item.item,
          isPull ? "pull-label" : "issue-label",
          of(["hold", "bug"]),
        ]);
      for (let n = below(3); n > 0; n--) {
        const peer = of(all);
        db.run("INSERT OR IGNORE INTO item_edge VALUES (?,?,?,?,?,?,'1')", [
          item.p,
          item.item,
          of(["closes", "blocked-by", "links"]),
          peer.p,
          peer.item,
          `["forge","${item.repo}","closing"]`,
        ]);
      }
      if (chance(3))
        event(item, "coverage-gap", {
          status: of(["open", "closed"]),
          reason: "unreachable",
          holdUntilAtMs: chance(2) ? null : NOW + 5_000,
          watermark: 0,
        });
      if (!isPull) continue;
      if (chance(4))
        event(item, "readiness-attempt", {
          watermark: 0,
          headSha: HEAD,
          since: chance(2) ? 0 : NOW - below(1_500_000),
          asked: chance(2) ? null : NOW - 1_000,
        });
      for (let n = below(3); n > 0; n--)
        event(item, "pull-readiness", {
          authorityGeneration: generation,
          evidenceRevision: chance(5) ? 1 : index + 100,
          expiresAtMs: NOW + 600_000,
          headSha: HEAD,
          baseSha: BASE,
          baseRef: "main",
          quiet: true,
          verdict: {
            reasons: chance(2) ? ["review"] : ["checks"],
            checks: of(["passed", "failed", "queued"]),
          },
          facts: {
            mergeable: of(["MERGEABLE", "CONFLICTING"]),
            managedBase: "main",
            threadsComplete: true,
            points: [],
            checks: [],
            policy: { requiredChecks: ["test"], holdLabels: ["hold"] },
          },
        });
      if (state !== "open" || chance(8))
        event(item, "pull-settlement", {
          outcome: state === "merged" ? "merged" : of(["closed", "reopened"]),
          mergeSha: HEAD,
        });
      for (let n = chance(4) ? 1 + below(2) : 0; n > 0; n--) {
        const issue = chance(4) ? item.id : of(issues).id;
        event(
          item,
          "pull-takeover",
          {
            repo: `sample/${item.repo}`,
            branch: `jig/${item.number}`,
            baseBranch: of(["main", "next"]),
            issue,
            actor: "someone",
          },
          issue,
        );
      }
    }
    // Work: orders, offers, attempts and effects on some items, a repair round
    // or a pickup, and the effects that opened the pull requests.
    let serial = 0;
    const effect = (
      workId: string,
      attempt: number,
      kind: string,
      target: object,
      status: string,
      evidence: object,
    ) => {
      serial++;
      db.run(
        "INSERT INTO effect VALUES ('work',?,?,?,?,?,?,'digest',1,?,?,?)",
        [
          // Not in the order of the rows, as real ones are not.
          `effect-${(serial * 7_919) % 10_007}`,
          workId,
          attempt,
          String(serial).padStart(32, "0"),
          kind,
          JSON.stringify(target),
          status,
          JSON.stringify(evidence),
          NOW - below(900_000),
        ],
      );
    };
    for (const { id } of all) {
      if (chance(2)) continue;
      const target = chance(4) ? of(issues).id : id;
      db.run("INSERT INTO work_order VALUES ('work',?,?,1,1,?,?,?)", [
        id,
        target,
        chance(2) ? null : NOW + 1_000,
        below(3),
        chance(2)
          ? "{}"
          : JSON.stringify({ waitingStage: "build", pickupPosition: 2 }),
      ]);
      const attempts = below(3);
      for (let no = 1; no <= attempts; no++) {
        const isOpen = no === attempts && chance(3);
        db.run("INSERT INTO offer VALUES ('work',?,?,'boot',?,1,1,?,?,?)", [
          `offer-${id}-${no}`,
          HOST,
          id,
          "claimed",
          NOW - 1,
          JSON.stringify(
            id.startsWith("pull:")
              ? {
                  round: {
                    task: "ci.repair",
                    headSha: HEAD,
                    baseSha: BASE,
                    checks: ["test"],
                  },
                }
              : {},
          ),
        ]);
        db.run(
          "INSERT INTO attempt VALUES ('work',?,?,?,'boot',1,?,?,NULL,NULL,?,?)",
          [
            id,
            no,
            HOST,
            `lease-${id}-${no}`,
            NOW + 60_000,
            isOpen
              ? null
              : of(["completed", "failed", "released:source-ineligible"]),
            NOW - below(900_000),
          ],
        );
        db.run("INSERT INTO attempt_recovery VALUES ('work',?,?,?,1)", [
          id,
          no,
          `offer-${id}-${no}`,
        ]);
        for (let n = below(3); n > 0; n--)
          effect(
            id,
            no,
            "launch",
            {
              model: "m",
              workflow: of(["ci.repair", "work"]),
              route: { account: "a" },
            },
            of(["running", "settled"]),
            { startedAtMs: NOW - below(900_000) },
          );
        if (chance(3))
          effect(
            id,
            no,
            "forge.write",
            { action: "comment" },
            "possibly-sent",
            {},
          );
        if (!id.startsWith("issue:") || chance(3)) continue;
        for (let n = 1 + below(2); n > 0; n--)
          effect(
            id,
            no,
            "forge.write",
            {
              action: "pr-open",
              repo: `Sample/${id.split(":")[2]}`,
              headBranch: "jig/one",
              baseBranch: of(["main", "main", "next"]),
            },
            "confirmed-applied",
            {
              appliedProof: {
                // One stored as a number names no pull request by itself.
                forgeRecordId: chance(6)
                  ? 100 + below(PULLS)
                  : String(100 + below(PULLS)),
              },
            },
          );
      }
      if (chance(4))
        db.run(
          "INSERT INTO offer VALUES ('work',?,?,'boot',?,1,1,'pending',?,'{}')",
          [`pending-${id}`, HOST, id, NOW + (chance(2) ? 5_000 : -5_000)],
        );
      if (chance(6))
        event({ p: "work", item: id }, "source-ineligible", {
          attempt: 1,
          leaseId: "x",
        });
    }
    for (const { id } of pulls)
      if (chance(3))
        db.run("INSERT INTO merge_wish VALUES ('work',?,?,?)", [
          id,
          `wish-${id}`,
          canonicalJson({
            pullId: id,
            wish: { state: of(["armed", "ended"]) },
          }),
        ]);
    for (let n = 0; n < 24; n++) {
      const item = of(all);
      const isRefusal = chance(3);
      db.run("INSERT INTO control_request VALUES ('work',?,?,?,?,1,?,?)", [
        `${isRefusal ? "refused:" : "control-"}${n}`,
        chance(4) ? JSON.stringify([item.p, item.item]) : item.id,
        isRefusal ? "hold" : of(["hold", "stop"]),
        isRefusal ? "hub" : "owner",
        chance(2)
          ? "{}"
          : JSON.stringify({
              args: { holdUntilAtMs: NOW + of([-1_000, 1_000]) },
            }),
        chance(5) ? "superseded" : null,
      ]);
    }
    // Hold what the opener of a pull request was ordered for. Nothing but its
    // work order leads from there to the pull request.
    db.run(`INSERT INTO control_request
      SELECT DISTINCT 'work','behind-'||o.target,o.target,'hold','owner',1,'{}',NULL
      FROM effect AS e JOIN work_order AS o ON o.p=e.p AND o.work_id=e.work_id
      WHERE json_extract(e.target_body,'$.action')='pr-open' AND o.target<>o.work_id
      LIMIT 3`);
    // Drawn by themselves, so that the records above stay as they are.
    const later = draws(seed + 9_000);
    for (const { id, workId, no, target } of db
      .query<{ id: string; workId: string; no: number; target: string }, []>(
        `SELECT a.rowid AS id,a.work_id AS workId,a.attempt_no AS no,w.target
          FROM attempt AS a JOIN work_order AS w USING (p,work_id)
          WHERE a.attempt_no=(SELECT max(attempt_no) FROM attempt WHERE work_id=a.work_id)
          ORDER BY a.work_id`,
      )
      .all()) {
      if (later.chance(2)) {
        db.run(
          "UPDATE work_order SET remaining=1 WHERE p='work' AND work_id=?",
          [workId],
        );
        db.run("INSERT INTO control_request VALUES ('work',?,?,?,?,1,?,?)", [
          `retry-${id}`,
          workId,
          "retry",
          "person",
          JSON.stringify({
            attempt: no,
            byPerson: true,
            recordedAtMs: NOW - 1_000,
          }),
          later.chance(4) ? "applied" : null,
        ]);
      }
      if (later.chance(2)) {
        const offerId = `declined-${id}`;
        const at = all.findIndex((item) => item.id === workId);
        const own = all[at];
        db.run(
          "INSERT INTO offer VALUES ('work',?,?,'boot',?,1,2,'declined',?,?)",
          [
            offerId,
            HOST,
            workId,
            NOW - 1,
            JSON.stringify({
              version: 1,
              inputs: [
                { partition: own?.p, target: own?.item, watermark: at + 100 },
              ],
              targets: [
                {
                  kind: "branch",
                  id: '["github.com","1001","refs/heads/jig/one"]',
                },
              ],
            }),
          ],
        );
        event(
          { p: "work", item: offerId },
          "offer-decline",
          { reason: "no-capacity", sampleSeq: 1, slots: 1, held: 1, walls: [] },
          later.chance(4) ? target : workId,
        );
      }
      if (later.chance(2))
        effect(
          workId,
          no,
          "forge.write",
          { action: "reply-thread", threadId: "thread", threadRevision: 2 },
          later.of(["confirmed-applied", "possibly-sent"]),
          {},
        );
    }
    event({ p: "work", item: "1002" }, "repo-hold-labels", {
      holdLabels: ["bug"],
    });
    event({ p: "work", item: partitionOf("1001") }, "publisher-base-move", {
      ref: "next",
    });
  });
  return all;
}

const outcome = (read: () => unknown) => {
  try {
    return { value: read(), error: undefined };
  } catch (error) {
    return { value: undefined, error: String(error) };
  }
};

test("a damaged record fails the items that need it, and no other of the same read", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const all = seedRecords(hub, 5);
  storeWork(hub, (db) => {
    // One damaged record of a kind, the first that there is.
    for (const [table, set, which] of [
      ["event_record", "body='{}'", "family='pull-takeover'"],
      ["event_record", "body='{}'", "family='pull-readiness'"],
      [
        "effect",
        "evidence=json_set(evidence,'$.startedAtMs',1.5)",
        "effect_kind='launch' AND work_id LIKE 'issue:%'",
      ],
      ["merge_wish", "body='{}'", "1"],
      ["source_item", "family_revision='[1]'", "source_kind='pull'"],
    ])
      expect(
        db.run(
          `UPDATE ${table} SET ${set} WHERE rowid=(SELECT min(rowid) FROM ${table} WHERE ${which})`,
        ).changes,
      ).toBe(1);
  });
  using db = new Database(hub.config.databasePath, {
    readonly: true,
    strict: true,
    safeIntegers: true,
  });
  db.run("BEGIN");
  const plain = drizzle(db);
  const pinned = {
    all: plain.all.bind(plain),
    run: plain.run.bind(plain),
    pinned: new Map<string, unknown>(),
  };
  const alone = workItemOperations(plain, () => NOW);
  const together = workItemOperations(pinned, () => NOW);
  const ids = all.map(({ id }) => id);
  completeWorkRead(together.prepareItems(ids));
  const failed = ids.filter((id) => {
    const read = ({ workItem, linkedItems }: typeof alone) =>
      outcome(() => {
        const work = workItem(id, REPOS);
        return work && [work, linkedItems(work.item, REPOS)];
      });
    const one = read(alone);
    expect([id, read(together)]).toEqual([id, one]);
    const wish = (db: Queries) => outcome(() => readMergeWish(db, id));
    expect([id, wish(pinned)]).toEqual([id, wish(plain)]);
    return one.error;
  });
  expect(failed.length).toBeGreaterThan(0);
  expect(failed.length).toBeLessThan(ids.length / 2);
}, 60_000);

/** The same reader, and the text of each query it is asked. */
function noting(db: Queries) {
  const dialect = new SQLiteSyncDialect();
  const sent: string[] = [];
  const queries: Queries = {
    ...db,
    all: <Row>(query: SQL) => {
      sent.push(dialect.sqlToQuery(query).sql);
      return db.all<Row>(query);
    },
  };
  return { queries, sent };
}

test("items read together are the items read one by one", async () => {
  const met = new Map<string, number>();
  const meet = (what: string, found: unknown) => {
    if (found) met.set(what, (met.get(what) ?? 0) + 1);
  };
  // 888 draws a repair round that the changes since the last read decide.
  for (const seed of [1, 22, 333, 888, 4_444]) {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const all = seedRecords(hub, seed);
    using db = new Database(hub.config.databasePath, {
      readonly: true,
      strict: true,
      safeIntegers: true,
    });
    db.run("BEGIN");
    const plain = drizzle(db);
    const pinned = {
      all: plain.all.bind(plain),
      run: plain.run.bind(plain),
      pinned: new Map<string, unknown>(),
    };
    const alone = workItemOperations(plain, () => NOW);
    const together = workItemOperations(pinned, () => NOW);
    const ids = all.map(({ id }) => id);
    for (let start = 0; start < ids.length; start += 50) {
      const some = ids.slice(start, start + 50);
      completeWorkRead(together.prepareItems(some));
      const managed = managedPullsOf(plain, some);
      const { queries, sent } = noting(pinned);
      expect(managedPullsOf(queries, some)).toEqual(managed);
      // Only the first batch looks through every effect for the openings.
      expect(sent.filter((text) => text.includes("'pr-open'"))).toHaveLength(
        start === 0 ? 1 : 0,
      );
      for (const [id, own] of managed)
        meet(
          `opened ${id.split(":")[0]}`,
          own.some(({ attempt }) => attempt !== undefined),
        );
      expect(itemFacts(pinned)?.items.size).toBeGreaterThanOrEqual(some.length);
      for (const id of some) {
        const target = all[(ids.indexOf(id) + 7) % all.length]?.id ?? id;
        const others = (db: Queries) => [
          blockingControls(db, id, id, NOW),
          blockingControls(db, id, target, NOW),
          lastSourceIneligibleAt(db, id),
          readMergeWish(db, id),
          [...answeredPoints(db, id)],
        ];
        meet("answered", answeredPoints(plain, id).size);
        // A row says it only while the offer would stand, so ask for the record.
        const declined = plain.all(
          sql`SELECT 1 FROM event_record WHERE family='offer-decline' AND binding=${id}`,
        ).length;
        expect([id, itemFacts(pinned)?.work.get(id)?.decline]).toEqual([
          id,
          declined > 0,
        ]);
        meet("decline", declined);
        meet("wish", readMergeWish(plain, id));
        expect([id, others(pinned)]).toEqual([id, others(plain)]);
      }
      // The same facts serve every viewer, whatever repositories a grant names
      // and however it changes between two reads.
      for (const repositories of [
        ["1001", "1002"],
        ["1001"],
        [],
        ["1002"],
        ["1001", "1002"],
      ])
        for (const id of some) {
          const one = outcome(() => alone.workItem(id, repositories));
          expect([
            id,
            outcome(() => together.workItem(id, repositories)),
          ]).toEqual([id, one]);
          expect(one.error).toBeUndefined();
          const work = one.value as ReturnType<typeof alone.workItem>;
          if (!work) continue;
          const links = alone.linkedItems(work.item, repositories);
          expect([id, together.linkedItems(work.item, repositories)]).toEqual([
            id,
            links,
          ]);
          meet("attempt", work.attempt);
          meet("order", work.order);
          meet("offer", work.offeredTo);
          meet("asked retry", work.askedRetry);
          meet("controls", work.controls.length);
          meet("refusal", work.refusalHold);
          meet("repair", work.repair);
          meet("rounds", work.repair?.rounds);
          meet("wait", work.pullJudgment?.unansweredSinceMs);
          meet("gap", work.failedRead);
          meet("settled", work.settled);
          meet("base", work.baseChanged);
          meet("links", links.links.length);
          meet("published", links.published.length);
          meet(
            "run",
            links.published.some(({ agentRun }) => agentRun),
          );
          meet(
            "handed over",
            links.published.some(({ hostId }) => !hostId),
          );
        }
    }
    // Another list of the same read asks for nothing twice, in any order.
    const again = noting(pinned);
    const { prepareItems, workItem, linkedItems } = workItemOperations(
      again.queries,
      () => NOW,
    );
    completeWorkRead(prepareItems(ids.toReversed()));
    expect(again.sent).toEqual([]);
    for (const id of ids) {
      const work = alone.workItem(id, REPOS);
      expect([id, workItem(id, REPOS)]).toEqual([id, work]);
      if (work)
        expect([id, linkedItems(work.item, REPOS)]).toEqual([
          id,
          alone.linkedItems(work.item, REPOS),
        ]);
    }
  }
  // Every kind of record was met, or the comparison would prove nothing of it.
  expect([...met.keys()].sort()).toEqual(
    [
      "answered",
      "asked retry",
      "attempt",
      "base",
      "controls",
      "decline",
      "gap",
      "handed over",
      "links",
      "offer",
      "opened issue",
      "opened pull",
      "order",
      "published",
      "refusal",
      "repair",
      "rounds",
      "run",
      "settled",
      "wait",
      "wish",
    ].sort(),
  );
}, 60_000);

test("a list that reads ahead shows what one that asks item by item shows", async () => {
  for (const seed of [6, 77, 808]) {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedRecords(hub, seed);
    using db = new Database(hub.config.databasePath, {
      readonly: true,
      strict: true,
      safeIntegers: true,
    });
    db.run("BEGIN");
    const plain = drizzle(db);
    const list = async (db: Queries, repositories: readonly string[]) => {
      const items: WorkItem[] = [];
      const fields = await scanWork(
        workItemOperations(db, () => NOW),
        () => Promise.resolve(),
        [repositories, 200, 0],
        (found) => items.push(...found),
      );
      return { fields, items };
    };
    for (const repositories of [REPOS, ["1001"], [], ["1002"], REPOS]) {
      const one = await list(plain, repositories);
      const pinned = {
        all: plain.all.bind(plain),
        run: plain.run.bind(plain),
        pinned: new Map<string, unknown>(),
      };
      expect(await list(pinned, repositories)).toEqual(one);
      expect(itemFacts(pinned)?.prepared.size ?? 0).toBe(one.items.length);
      expect(one.items.length > 20).toBe(repositories.length > 0);
    }
  }
}, 60_000);

test("one read keeps the facts of a bounded number of items", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  using db = new Database(hub.config.databasePath, {
    readonly: true,
    strict: true,
    safeIntegers: true,
  });
  db.run("BEGIN");
  const plain = drizzle(db);
  const pinned = {
    all: plain.all.bind(plain),
    run: plain.run.bind(plain),
    pinned: new Map<string, unknown>(),
  };
  const { prepareItems } = workItemOperations(pinned, () => NOW);
  const ids = Array.from(
    { length: 2_500 },
    (_, n) => `pull:github.com:1001:${n + 1}`,
  );
  completeWorkRead(prepareItems(ids));
  expect(itemFacts(pinned)?.prepared.size).toBe(2_000);
  completeWorkRead(prepareItems(ids));
  expect(itemFacts(pinned)?.prepared.size).toBe(500);
});

test("many batches look through the effects as often as one", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const ids = seedRecords(hub, 5).map(({ id }) => id);
  using db = new Database(hub.config.databasePath, {
    readonly: true,
    strict: true,
    safeIntegers: true,
  });
  db.run("BEGIN");
  const plain = drizzle(db);
  // No index leads to the effects that opened a pull request.
  const searches = (size: number) => {
    const { queries, sent } = noting({
      all: plain.all.bind(plain),
      run: plain.run.bind(plain),
      pinned: new Map<string, unknown>(),
    });
    const { prepareItems } = workItemOperations(queries, () => NOW);
    for (let from = 0; from < ids.length; from += size)
      completeWorkRead(prepareItems(ids.slice(from, from + size)));
    return sent.filter((text) => text.includes("='pr-open'")).length;
  };
  expect(searches(ids.length)).toBeGreaterThan(0);
  expect(searches(10)).toBe(searches(ids.length));
});
