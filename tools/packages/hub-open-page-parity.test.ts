// Scope: the statements that an open page's reads share give what reading each
// pull request and each piece of work by itself gives, over random histories.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import { controlInForce } from "../../packages/hub/src/storage/controls-in-force.ts";
import {
  followupState,
  managedProofs,
  managedPullRoster,
} from "../../packages/hub/src/storage/followup.ts";
import {
  askedDispatch,
  waitingDispatch,
} from "../../packages/hub/src/storage/offers.ts";
import {
  allOpenedPulls,
  openedPullEffect,
  openedPullNumber,
  openedPullsInParts,
} from "../../packages/hub/src/storage/publication.ts";
import { workRecords } from "../../packages/hub/src/storage/work-groups.ts";
import { completeWorkRead } from "../../packages/hub/src/storage/work-read-rows.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { openWork, storeWork } from "./hub-work-fixture.ts";

const NOW = 1_900_000_000_000;
const HOST = "d".repeat(32);
const SHA = "a".repeat(40);
const PULLS = Array.from({ length: 60 }, (_, n) => 100 + n);
const REPOS = ["1001", "1002"];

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

/** Pull requests that an attempt opened or an owner handed over, in every
 * state of their merge, their follow-up and the work before and after it. */
function seedHistory(hub: TestHub, seed: number) {
  const { below, chance, of } = draws(seed);
  storeWork(hub, (db) => {
    db.exec("PRAGMA wal_autocheckpoint=0");
    let serial = 0;
    const order = (id: string) =>
      db.run("INSERT INTO work_order VALUES ('work',?,?,1,?,?,?,?)", [
        id,
        id,
        1 + below(3),
        chance(5) ? NOW + 1_000 : null,
        below(2),
        of([
          "{}",
          "{}",
          '{"waitingStage":"build"}',
          '{"waitingStage":"pickup"}',
          '{"pickupPosition":3}',
          '{"pickupPosition":"3"}',
        ]),
      ] as never);
    const attempt = (
      id: string,
      no: number,
      terminal: string | null,
      payload: object,
      evaluation = no,
    ) => {
      db.run("INSERT INTO offer VALUES ('work',?,?,'boot',?,1,?,?,?,?)", [
        `offer-${id}-${no}`,
        HOST,
        id,
        evaluation,
        "claimed",
        NOW - 1,
        JSON.stringify({ inputs: [], targets: [], ...payload }),
      ]);
      db.run(
        "INSERT INTO attempt VALUES ('work',?,?,?,'boot',1,?,?,NULL,NULL,?,?)",
        [id, no, HOST, `lease-${id}-${no}`, NOW + 60_000, terminal, NOW - 5],
      );
      if (!chance(12))
        db.run("INSERT INTO attempt_recovery VALUES ('work',?,?,?,1)", [
          id,
          no,
          `offer-${id}-${no}`,
        ]);
    };
    const opened = (id: string, no: number, pull: number, repo: string) =>
      db.run(
        "INSERT INTO effect VALUES ('work',?,?,?,?,'forge.write',?,'digest',1,'confirmed-applied',?,1)",
        [
          `open-${++serial}`,
          id,
          no,
          String(serial).padStart(32, "0"),
          JSON.stringify({
            action: "pr-open",
            // An effect may name no repository.
            ...(chance(8) ? {} : { repo: chance(8) ? "" : `sample/${repo}` }),
            headBranch: "jig/one",
            baseBranch: "main",
          }),
          JSON.stringify({
            appliedProof: { forgeRecordId: chance(8) ? pull : String(pull) },
          }),
        ],
      );
    const event = (p: string, item: string, family: string, body: object) =>
      db.run(
        `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
          VALUES (?1,?2,?3,(SELECT COALESCE(MAX(revision),0)+1 FROM event_record
            WHERE p=?1 AND family=?2 AND entity=?3),?3,1,?4)`,
        [p, family, item, JSON.stringify({ version: 1, ...body })],
      );
    for (const repo of REPOS)
      for (const number of PULLS) {
        const p = `repo:["github.com","${repo}"]`;
        const item = `["pull",${number}]`;
        const issue = `issue:github.com:${repo}:${number + 1_000}`;
        const pull = `pull:github.com:${repo}:${number}`;
        const merged = !chance(4);
        db.run(
          `INSERT INTO source_item(p,item,source_kind,source_state,repo,pr_number,
            family_revision,evidence_rev,title,presence)
            VALUES (?,?,'pull',?,?,?,'{}',1,'Pull','{}')`,
          [p, item, merged ? of(["merged", "closed"]) : "open", repo, number],
        );
        if (chance(6))
          event(p, item, "pull-settlement", {
            outcome: of(["closed", "reopened"]),
          });
        if (merged && !chance(6))
          event(p, item, "pull-settlement", {
            outcome: "merged",
            mergeSha: SHA,
          });
        if (chance(6))
          event(p, item, "pull-takeover", {
            repo: `sample/${repo}`,
            branch: "jig/one",
            baseBranch: "main",
            issue,
            actor: "someone",
          });
        // Work that was considered and never started.
        order(`issue:github.com:${repo}:${number + 5_000}`);
        order(issue);
        const explicit = chance(2) ? {} : { automatic: true };
        for (let no = 1; no <= 1 + below(3); no++)
          attempt(
            issue,
            no,
            of(["completed", "failed", "asked", "asked"]),
            explicit,
            1 + below(3),
          );
        if (!chance(8)) opened(issue, 1, number, repo);
        // An attempt may open more than one.
        if (number % 9 === 0) opened(issue, 1, number + 500, repo);
        if (!chance(3))
          db.run("INSERT INTO offer VALUES ('work',?,?,'boot',?,1,?,?,?,?)", [
            `next-${issue}`,
            HOST,
            issue,
            of([3, 4, 4]),
            of(["pending", "declined", "invalidated"]),
            NOW + (chance(2) ? 5_000 : -5_000),
            JSON.stringify(explicit),
          ]);
        if (chance(4)) continue;
        order(pull);
        const tries = 1 + below(3);
        for (let no = 1; no <= tries; no++)
          attempt(
            pull,
            no,
            no === tries && chance(6)
              ? null
              : of(["completed", "completed", "failed", "released:stopped"]),
            chance(3)
              ? { round: { task: "ci.repair" } }
              : { followup: { mergeSha: SHA, prNumber: number, issue } },
          );
        if (chance(8))
          db.run("INSERT INTO control_request VALUES ('work',?,?,?,?,1,?,?)", [
            `control-${pull}`,
            chance(2) ? pull : issue,
            of(["hold", "stop"]),
            "owner",
            chance(2)
              ? "{}"
              : JSON.stringify({ args: { holdUntilAtMs: NOW - 1 } }),
            chance(4) ? "superseded" : null,
          ]);
      }
  });
}

function reader(hub: TestHub) {
  const stored = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const db: Queries = drizzle(stored);
  return { db, [Symbol.dispose]: () => stored.close() };
}

test("a pull request leaves the managed ones exactly when its follow-up is over", async () => {
  let left = 0;
  let overAndListed = 0;
  let working = 0;
  for (const seed of [3, 44, 505, 6_006]) {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedHistory(hub, seed);
    using read = reader(hub);
    const { db } = read;
    const opened = db.all<{ work_id: string; number: string | number }>(
      sql`SELECT e.work_id,${openedPullNumber} AS number FROM effect AS e
        WHERE ${openedPullEffect}`,
    );
    const taken = new Set(
      db
        .all<{ p: string; entity: string }>(
          sql`SELECT p,entity FROM event_record WHERE family='pull-takeover'`,
        )
        .map(({ p, entity }) => `${p} ${entity}`),
    );
    for (const ids of [["1001"], ["1002"], REPOS, ["9999"]]) {
      const listed = new Set(
        managedProofs(db, ids).map(
          ({ partition, item }) => `${partition} ${item}`,
        ),
      );
      const members: string[] = [];
      const inbox: string[] = [];
      for (const repo of ids.filter((id) => REPOS.includes(id)))
        for (const number of PULLS) {
          const key = `repo:["github.com","${repo}"] ["pull",${number}]`;
          const id = `pull:github.com:${repo}:${number}`;
          const managed =
            taken.has(key) ||
            opened.some(
              (row) =>
                String(row.number) === String(number) &&
                row.work_id.startsWith(`issue:github.com:${repo}:`),
            );
          const state = managed ? followupState(db, id, NOW)?.kind : undefined;
          if (state === "working") working += 1;
          // One whose follow-up is over may stay in, and nothing else goes.
          if (managed && !listed.has(key)) {
            const closed = db.all(
              sql`SELECT 1 FROM source_item AS i WHERE p=${key.split(" ")[0]}
                AND item=${key.split(" ")[1]} AND source_state='closed'
                AND json_extract((SELECT body FROM event_record WHERE p=i.p
                  AND family='pull-settlement' AND entity=i.item
                  ORDER BY revision DESC LIMIT 1),'$.outcome') IS NOT 'merged'`,
            );
            if (!closed.length) {
              expect([id, state]).toEqual([id, "done"]);
              left += 1;
            }
          } else if (state === "done") overAndListed += 1;
          expect([id, listed.has(key) && !managed]).toEqual([id, false]);
          if (listed.has(key) && state !== undefined && state !== "done")
            members.push(id);
          if (state === "person") inbox.push(id);
        }
      const roster = managedPullRoster(db, ids, NOW);
      expect(new Set(roster.members).isSupersetOf(new Set(members))).toBe(true);
      expect(
        roster.members.filter(
          (id) => followupState(db, id, NOW)?.kind === "done",
        ),
      ).toEqual([]);
      expect(new Set(roster.inbox).isSupersetOf(new Set(inbox))).toBe(true);
    }
    const pulls = allOpenedPulls(db);
    expect(pulls.length).toBeGreaterThan(20);
    // Some attempts opened several, so a part also ends between two of them.
    expect(
      new Set(pulls.map(({ workId, attempt }) => `${workId} ${attempt}`)).size,
    ).toBeLessThan(pulls.length);
    for (const part of [1, 2, 7])
      expect(completeWorkRead(openedPullsInParts(db, part))).toEqual(pulls);
  }
  // Each kind was met, or the comparison would prove nothing of it.
  expect(left).toBeGreaterThan(60);
  expect(overAndListed).toBeGreaterThan(10);
  expect(working).toBeGreaterThan(10);
}, 60_000);

/** The same records asked of each attempt and offer in turn. */
const recordsOneByOne = (db: Queries) =>
  db.all(sql`SELECT id,MAX(started) AS started,MAX(handed) AS handed FROM (
      SELECT a.work_id AS id,1 AS started,0 AS handed FROM attempt AS a
      WHERE a.p='work' AND (a.terminal IS NULL OR EXISTS (
        SELECT 1 FROM work_order w WHERE w.p=a.p AND w.work_id=a.work_id
        AND (w.next_due IS NOT NULL OR json_extract(w.eligibility,'$.waitingStage') IS NOT NULL)
      ))
      UNION ALL SELECT c.target,1,0 FROM control_request c WHERE c.p='work'
        AND ${controlInForce(NOW)}
        AND EXISTS (SELECT 1 FROM attempt a WHERE a.p=c.p AND a.work_id=c.target)
      UNION ALL SELECT o.work_id,
        EXISTS (SELECT 1 FROM attempt a WHERE a.p=o.p AND a.work_id=o.work_id),1
      FROM offer o JOIN work_order w USING (p,work_id) WHERE o.p='work'
        AND ((o.status='pending' AND o.expires_ms>${NOW}) OR ${waitingDispatch} OR ${askedDispatch})
      UNION ALL SELECT work_id,0,1 FROM work_order WHERE p='work'
        AND (json_extract(eligibility,'$.waitingStage')='pickup'
          OR json_type(eligibility,'$.pickupPosition')='integer')
    ) GROUP BY id`);

test("the work the groups start from is what each attempt and offer says", async () => {
  const met: number[] = [];
  for (const seed of [8, 99, 1_010, 11_011]) {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    seedHistory(hub, seed);
    using read = reader(hub);
    const { db } = read;
    const records = recordsOneByOne(db);
    expect(workRecords(db, NOW, [])).toEqual(records as never);
    expect(records.length).toBeGreaterThan(50);
    for (const which of [askedDispatch, waitingDispatch])
      met.push(
        db.all(
          sql`SELECT 1 FROM offer o JOIN work_order w USING (p,work_id)
            WHERE o.p='work' AND ${which}`,
        ).length,
      );
  }
  // Two seeds at least met each kind of dispatch.
  expect(met.filter((n, at) => at % 2 === 0 && n > 0).length).toBeGreaterThan(
    1,
  );
  expect(met.filter((n, at) => at % 2 === 1 && n > 0).length).toBeGreaterThan(
    1,
  );
}, 60_000);
