// Scope: how many statements the Hub sends to its database for one call. On
// SQLite a statement costs microseconds; on a database server each one is a
// round trip that the whole Hub waits for (ADR-0016, 2026-12-23). The limits
// leave a little room above the 63, 320 and 7 that were counted last.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  offerToRunner,
  open,
  recoveryFixture,
  runner,
} from "../design/hub-storage-recovery-fixture.ts";
import { botMerge, openAdoption } from "./hub-adoption-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { LINEAR_PARTITION, REPO_ID, TEAM } from "./hub-intake-fixture.ts";
import { success } from "./hub-read-fixture.ts";
import { PULL_WORK } from "./hub-takeover-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { openWork, SECRETS, storeWork, WIDGETS } from "./hub-work-fixture.ts";
import {
  manageListedPulls,
  seedWorkList,
} from "./hub-work-list-scale-fixture.ts";

/** What a signed-in dashboard sends with its reads. */
const DASHBOARD = {
  ...asAlice,
  "x-jig-active-work": "1",
  "x-jig-work-rounds": "1",
  "x-jig-work-identity": "1",
  "x-jig-work-outside": "1",
  "x-jig-inbox-replaced": "1",
};

/** Counts every statement that runs from here on, also one prepared later. */
function countStatements() {
  let count = 0;
  const { prepare, query, run } = Database.prototype;
  const seen = new WeakSet<object>();
  const counted = <Args extends unknown[], Result>(
    call: (...args: Args) => Result,
  ) =>
    ((...args: Args) => {
      count++;
      return call(...args);
    }) as never;
  const watched = (make: typeof prepare) =>
    function (this: Database, ...args: Parameters<typeof prepare>) {
      const statement = make.apply(this, args);
      // `query` keeps a statement and hands the same one out again.
      if (seen.has(statement)) return statement;
      seen.add(statement);
      for (const method of ["all", "get", "run", "values", "iterate"] as const)
        statement[method] = counted(statement[method].bind(statement));
      return statement;
    };
  const spies = [
    spyOn(Database.prototype, "prepare").mockImplementation(
      watched(prepare) as typeof prepare,
    ),
    spyOn(Database.prototype, "query").mockImplementation(
      watched(query as typeof prepare) as typeof query,
    ),
    spyOn(Database.prototype, "run").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof run>
    ) {
      count++;
      return run.apply(this, args);
    } as typeof run),
  ];
  return {
    async during(call: () => Promise<unknown>) {
      const before = count;
      await call();
      return count - before;
    },
    [Symbol.dispose]() {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

test("a claim stays near the statements counted for ADR-0016", async () => {
  using statements = countStatements();
  using fixture = recoveryFixture();
  using hub = await open(fixture);
  const claim = await offerToRunner(hub, runner);
  const sent = await statements.during(async () => {
    expect((await hub.claimWork(claim)).ok).toBe(true);
  });
  expect(sent).toBeGreaterThan(0);
  expect(sent).toBeLessThan(70);
});

test("a list of 1,000 open pull requests stays near the statements counted for ADR-0016", async () => {
  using statements = countStatements();
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub, true);
  manageListedPulls(hub, scratch.clock.now());
  await hub.admin.allowViewer({
    ...terms,
    repositories: [WIDGETS.repoId, SECRETS.repoId],
    capabilities: ["work.read", "health.read"],
  });
  let pageCursor: string | undefined;
  const page = () =>
    statements.during(async () => {
      const reply = await ask(
        hub,
        "feed",
        "/feed/snapshot",
        DASHBOARD,
        frame("viewer.snapshot", {
          views: ["work", "merge", "inbox", "health"],
          limit: 200,
          ...(pageCursor === undefined ? {} : { pageCursor }),
        }),
      );
      const { rows, page } = reply.payload as unknown as {
        rows: unknown[];
        page: { nextCursor: string };
      };
      expect(rows).toHaveLength(200);
      pageCursor = page.nextCursor;
    });
  // Read two hundred items at a time, not one by one.
  const first = await page();
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThan(165);
  expect(await page()).toBeLessThan(10);
}, 60_000);

/** Merges of a listed author that the Hub has not read whole. The Hub's own
 * work opened them, or somebody else did. */
function addMerges(
  hub: Parameters<typeof storeWork>[0],
  first: number,
  count: number,
  isOpenedHere: boolean,
) {
  storeWork(hub, (db) => {
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.transaction(() => {
      for (let number = first; number < first + count; number++) {
        db.run(
          `INSERT INTO source_item (p,item,source_kind,source_state,repo,pr_number,
            family_revision,evidence_rev,title,author,closed_ms,presence)
          SELECT p,json_array('pull',?1),source_kind,source_state,repo,?1,
            family_revision,evidence_rev,title,author,closed_ms,presence
          FROM source_item WHERE pr_number=7`,
          [number],
        );
        if (isOpenedHere)
          db.run(
            `INSERT INTO effect VALUES ('work',?1,?2,1,printf('%032d',?3),
              'forge.write','{"action":"pr-open"}','digest',1,'confirmed-applied',
              json_object('appliedProof',json_object('forgeRecordId',?4)),1)`,
            [
              `opened-${number}`,
              `${PULL_WORK.replace("pull:", "issue:")}${number}`,
              number,
              String(number),
            ],
          );
      }
    })();
  });
}

test("a look at the merges of listed authors judges each one once", async () => {
  using statements = countStatements();
  await using on = await openAdoption(undefined, false, String(REPO_ID));
  expect((await on.store().addPartition(LINEAR_PARTITION)).ok).toBe(true);
  await on.look();
  // One merge waits for an issue that Linear does not show.
  on.reads.answer("JigLinearIssueNumber", () =>
    success({ team: { id: TEAM, key: "ENG", issues: { nodes: [] } } }),
  );
  await on.sees({ more: { ...botMerge(on.at(1)), title: "Do it (ENG-42)" } });
  expect(on.told).toEqual([`${PULL_WORK} issue-unread`]);
  const look = () => statements.during(on.look);

  addMerges(on.hub, 100, 1, true);
  const alone = await look();
  expect(alone).toBeGreaterThan(0);
  // Which pull requests the Hub opened is one read for all of them.
  addMerges(on.hub, 200, 40, true);
  expect(await look()).toBe(alone);
  // Any other merge costs a few reads of its own, once.
  addMerges(on.hub, 300, 40, false);
  const others = await look();
  expect(others).toBeGreaterThanOrEqual(alone + 40);
  expect(others).toBeLessThanOrEqual(alone + 40 * 6);
  expect(on.told).toEqual([`${PULL_WORK} issue-unread`]);
});
