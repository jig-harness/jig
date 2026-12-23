// Scope: Work listed by a machine's ended attempts of one outcome, as a
// figure of Last 24 hours asks for it: what each reader sees of it, and what
// it reads at the size of a busy day.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { readEndedWork } from "../../packages/hub/src/storage/measurement/host-metrics.ts";
import type { WorkListReply } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, hello, terms } from "./hub-viewer-requests.ts";
import { openWork, SECRETS, storeWork, WIDGETS } from "./hub-work-fixture.ts";
import { seedWorkList } from "./hub-work-list-scale-fixture.ts";

const MACHINE = "e".repeat(32);
const HOUR = 3_600_000;
const sort = [{ field: "priority", direction: "asc" }] as const;
const fleet = {
  ...terms,
  repositories: [WIDGETS.repoId, SECRETS.repoId],
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
} as const;

/** Attempts `1..attempts` of each issue `first..last` ended on the machine
 * within the last hours, the first one completed and the others failed, as the
 * attempts and the machine's reports of them. Each work order was offered on
 * its own issue. */
function endAttempts(
  hub: TestHub,
  nowMs: number,
  first: number,
  last: number,
  attempts: number,
) {
  storeWork(hub, (db) => {
    db.exec("PRAGMA wal_autocheckpoint=0");
    db.transaction(() => {
      const ended = `WITH RECURSIVE issues(n) AS (
          VALUES(?) UNION ALL SELECT n+1 FROM issues WHERE n<?
        ), tries(a) AS (VALUES(1) UNION ALL SELECT a+1 FROM tries WHERE a<?),
        work AS (SELECT n,a,'issue:github.com:1001:'||n AS id,
          ${HOUR}*((n*7+a)%20) AS ago FROM issues,tries)`;
      db.run(
        `${ended}
        INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,
          observed_ms,coverage,work_id,attempt_no,generation,host_id,run_id,
          parent_id,external_actor_id,principal_id,details)
        SELECT 'work',json_array('host',?),json_array('result',id,a),1,id,
          ?-ago,?-ago,'complete',id,a,1,?,'run-'||n||'-'||a,NULL,NULL,NULL,
          json_object('resultKind','terminal','outcome',
            CASE WHEN a=1 THEN 'completed' ELSE 'failed' END)
        FROM work`,
        [first, last, attempts, MACHINE, nowMs, nowMs, MACHINE],
      );
      db.run(
        `${ended}
        INSERT OR IGNORE INTO attempt(p,work_id,attempt_no,host_id,boot,generation,
          lease_id,expires_ms,patch_digest,proposal,terminal,granted_ms)
        SELECT 'work',id,a,?,'boot',1,'ended-'||n||'-'||a,?-ago,NULL,NULL,
          CASE WHEN a=1 THEN 'completed' ELSE 'failed' END,?-ago-60000
        FROM work`,
        [first, last, attempts, MACHINE, nowMs, nowMs],
      );
      db.run(
        `${ended}
        INSERT INTO offer(p,offer_id,host_id,boot,work_id,grant_rev,evaluation,
          status,expires_ms,payload)
        SELECT 'work','ended-'||n,?,'boot',id,1,1,'claimed',?,
          json_object('inputs',json_array(json_object(
            'partition','tracker:github.com','target',json_array('1001',CAST(n AS TEXT))||'')))
        FROM work WHERE a=1`,
        [first, last, attempts, MACHINE, nowMs],
      );
    })();
  });
}

async function list(hub: TestHub, filter: object, limit = 50) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/work/list",
    asAlice,
    frame("work.list", { filter, sort, limit }),
  );
  return reply;
}

const failed = (outcome = "failed") => ({
  endedOn: { hostId: MACHINE, outcome },
});

type Page = WorkListReply["payload"];
const listed = (page: Page) =>
  page.items.map(({ workId }) => workId.split(":").at(-1)).sort();

test("a figure's items are those a reader may see, and the count leaves nothing to derive", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub);
  // Issues 4848 and 4849 belong to the first repository, 4850 and 4851 to the
  // second one.
  endAttempts(hub, scratch.clock.now(), 4848, 4851, 2);
  await hub.admin.allowViewer(fleet);
  expect((await hello(hub, asAlice)).payload).toMatchObject({
    workFilters: ["endedOn"],
  });
  const asked = await list(hub, failed());
  const both = asked.payload as unknown as Page;
  expect(listed(both)).toEqual(["4848", "4849", "4850", "4851"]);
  expect(both.endedAttempts).toEqual({ attempts: 4, items: 4 });
  const done = (await list(hub, failed("completed")))
    .payload as unknown as Page;
  expect(done.endedAttempts).toEqual({ attempts: 4, items: 4 });
  expect(
    ((await list(hub, failed("aborted"))).payload as unknown as Page)
      .endedAttempts,
  ).toEqual({ attempts: 0, items: 0 });
  // Asking for one repository leaves the other out without hiding anything.
  const asked1 = (await list(hub, { ...failed(), repoIds: [WIDGETS.repoId] }))
    .payload as unknown as Page;
  expect(listed(asked1)).toEqual(["4848", "4849"]);
  expect(asked1.endedAttempts).toEqual({ attempts: 2, items: 2 });

  // Without the second repository its items and attempts are gone, and the
  // answer says only that it is partial.
  await hub.admin.allowViewer({ ...fleet, repositories: [WIDGETS.repoId] });
  const one = (await list(hub, failed())).payload as unknown as Page;
  expect(listed(one)).toEqual(["4848", "4849"]);
  expect(one.endedAttempts).toEqual({ attempts: 2, items: 2, partial: true });

  // A reader of the work alone neither sees the filter offered nor reads it.
  await hub.admin.allowViewer({ ...fleet, fleetScope: "none" });
  expect((await hello(hub, asAlice)).payload).not.toHaveProperty("workFilters");
  const refused = await list(hub, failed());
  expect(refused.payload).toMatchObject({ code: "outside-scope" });
}, 60_000);

/** The rows each statement answered with, while it is in use. */
function countRows() {
  const counted = { rows: 0, runs: 0 };
  const prepare = Database.prototype.prepare;
  const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database,
    ...args: Parameters<typeof prepare>
  ) {
    const statement = prepare.apply(this, args);
    const wrap = (run: (...values: never[]) => unknown[]) =>
      ((...values: never[]) => {
        const rows = run.apply(statement, values);
        counted.runs++;
        counted.rows += rows.length;
        return rows;
      }) as never;
    statement.all = wrap(statement.all);
    statement.values = wrap(statement.values as never);
    return statement;
  } as typeof prepare);
  return Object.assign(counted, {
    reset: () => Object.assign(counted, { rows: 0, runs: 0 }),
    [Symbol.dispose]: () => spy.mockRestore(),
  });
}

test("at 12,000 attempts of a day a figure's page reads about what the whole list reads", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub);
  // One machine ended every attempt of the day: three on each of 4,000 issues.
  endAttempts(hub, scratch.clock.now(), 100, 4099, 3);
  await hub.admin.allowViewer(fleet);
  using counted = countRows();
  const measured = async (filter: object, limit: number) => {
    counted.reset();
    const reply = await list(hub, filter, limit);
    expect(reply.status).toBe(200);
    return {
      rows: counted.rows,
      runs: counted.runs,
      bytes: Buffer.byteLength(JSON.stringify(reply)),
      page: reply.payload as unknown as Page,
    };
  };
  const whole = await measured({}, 50);
  const figure = await measured(failed(), 50);
  // The page reads the day at the snapshot of its rows; the same read here,
  // apart, gives its share.
  using stored = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const [grant] = stored
    .query<{ subject: string; grant_rev: bigint }, []>(
      "SELECT subject,grant_rev FROM access_revision WHERE p='work'",
    )
    .all();
  counted.reset();
  const day = readEndedWork(
    drizzle(stored),
    {
      subject: grant?.subject ?? "",
      grantRevision: Number(grant?.grant_rev),
      repositories: [WIDGETS, SECRETS],
    },
    MACHINE,
    "failed",
    scratch.clock.now(),
  );
  expect(day).toMatchObject({ ok: true, partial: false });
  const dayRows = { rows: counted.rows, runs: counted.runs };
  expect(figure.page.endedAttempts).toEqual({ attempts: 8_000, items: 4_000 });
  expect(figure.page.items).toHaveLength(50);
  console.log(
    JSON.stringify({
      unfiltered: { rows: whole.rows, runs: whole.runs, bytes: whole.bytes },
      endedOn: { rows: figure.rows, runs: figure.runs, bytes: figure.bytes },
      day: dayRows,
    }),
  );
  // The day, within the page, adds a row per item of the figure and a few
  // statements.
  expect(figure.runs).toBeLessThanOrEqual(whole.runs + 5);
  // A row for each of the 4,000 items, and a few of the grant.
  expect(dayRows.rows).toBeLessThanOrEqual(4_000 + 8);
  expect(figure.rows).toBeGreaterThan(dayRows.rows);
  expect(figure.rows).toBeLessThanOrEqual(whole.rows * 1.5);
  expect(figure.bytes).toBeLessThanOrEqual(whole.bytes * 1.05);
}, 120_000);
