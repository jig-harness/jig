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
import { endAttempts, seedWorkList } from "./hub-work-list-scale-fixture.ts";

const MACHINE = "e".repeat(32);
const sort = [{ field: "priority", direction: "asc" }] as const;
const fleet = {
  ...terms,
  repositories: [WIDGETS.repoId, SECRETS.repoId],
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
} as const;

async function list(
  hub: TestHub,
  filter: object,
  limit = 50,
  order?: typeof sort,
) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/work/list",
    asAlice,
    frame("work.list", { filter, sort: order, limit }),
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
  endAttempts(hub, MACHINE, scratch.clock.now(), 4848, 4851, 2);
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

test("a machine's day refuses corrupt stored boundaries", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub);
  endAttempts(hub, MACHINE, scratch.clock.now(), 4848, 4848, 2);
  await hub.admin.allowViewer(fleet);
  using stored = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const [grant] = stored
    .query<{ subject: string; grant_rev: bigint }, []>(
      "SELECT subject,grant_rev FROM access_revision WHERE p='work'",
    )
    .all();
  const day = () =>
    readEndedWork(
      drizzle(stored),
      {
        subject: grant?.subject ?? "",
        grantRevision: Number(grant?.grant_rev),
        repositories: [WIDGETS],
      },
      MACHINE,
      "failed",
      scratch.clock.now(),
    );
  for (const boundary of ['["another/repo"]', "[]", "{}", '["1001",1]', "["]) {
    storeWork(hub, (db) => {
      db.run("UPDATE observation SET boundary=? WHERE host_id=?", [
        boundary,
        MACHINE,
      ]);
    });
    if (boundary === '["another/repo"]' || boundary === "[]")
      expect(day()).toMatchObject({
        ok: true,
        partial: true,
        attempts: new Map(),
      });
    else
      expect(day).toThrow(
        expect.objectContaining({ code: "invalid-database" }),
      );
  }
});

const bytesOf = (rows: readonly unknown[]) =>
  rows.reduce<number>(
    (sum, row) =>
      sum +
      Buffer.byteLength(
        JSON.stringify(row, (_key, value) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      ),
    0,
  );

/** The rows, statements and returned row bytes of each statement, while it is
 * in use. */
function countRows() {
  const counted = { rows: 0, runs: 0, bytes: 0 };
  const prepare = Database.prototype.prepare;
  const spy = spyOn(Database.prototype, "prepare").mockImplementation(function (
    this: Database,
    ...args: Parameters<typeof prepare>
  ) {
    const statement = prepare.apply(this, args);
    const wrap = (run: (...values: never[]) => unknown[]) =>
      ((...values: never[]) => {
        const rows = run.apply(statement, values) as unknown[];
        counted.runs++;
        counted.rows += rows.length;
        counted.bytes += bytesOf(rows);
        return rows;
      }) as never;
    statement.all = wrap(statement.all);
    statement.values = wrap(statement.values as never);
    return statement;
  } as typeof prepare);
  return Object.assign(counted, {
    reset: () => Object.assign(counted, { rows: 0, runs: 0, bytes: 0 }),
    [Symbol.dispose]: () => spy.mockRestore(),
  });
}

async function checkDayReadBudget(
  _name: string,
  order: typeof sort | undefined,
  narrowed: boolean,
) {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  seedWorkList(hub);
  // About 5,000 items, or only the 4,000 of the machine's day, so the
  // comparison also measures a day whose work barely narrows the list.
  if (narrowed)
    storeWork(hub, (db) => {
      db.run(
        "DELETE FROM source_item WHERE evidence_rev BETWEEN 4100 AND 5096",
      );
    });
  // One machine ended every attempt of the day: three on each of 4,000 issues.
  endAttempts(hub, MACHINE, scratch.clock.now(), 100, 4099, 3);
  await hub.admin.allowViewer(fleet);
  using counted = countRows();
  const measured = async (filter: object, limit: number) => {
    counted.reset();
    const reply = await list(hub, filter, limit, order);
    expect(reply.status).toBe(200);
    return {
      rows: counted.rows,
      runs: counted.runs,
      bytes: counted.bytes,
      replyBytes: Buffer.byteLength(JSON.stringify(reply)),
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
  const dayRows = {
    rows: counted.rows,
    runs: counted.runs,
    bytes: counted.bytes,
  };
  expect(figure.page.endedAttempts).toEqual({
    attempts: 8_000,
    items: 4_000,
  });
  expect(figure.page.items).toHaveLength(50);
  console.log(
    JSON.stringify({
      unfiltered: { rows: whole.rows, runs: whole.runs, bytes: whole.bytes },
      endedOn: { rows: figure.rows, runs: figure.runs, bytes: figure.bytes },
      day: dayRows,
    }),
  );
  // The filtered page reads and returns no more than the unfiltered one.
  expect(figure.rows).toBeLessThanOrEqual(whole.rows);
  expect(figure.bytes).toBeLessThanOrEqual(whole.bytes);
  // Its reply carries the day's counts beside a page of the same size.
  expect(figure.replyBytes).toBeLessThanOrEqual(whole.replyBytes * 1.05);
  // The day, within the page, adds a few statements and one row of items.
  expect(figure.runs).toBeLessThanOrEqual(whole.runs + 5);
  expect(dayRows.rows).toBeLessThanOrEqual(8);
}

test.each([
  ["default", undefined, false],
  ["priority", sort, false],
  ["default, only the day's items", undefined, true],
  ["priority, only the day's items", sort, true],
] as const)(
  "at 12,000 ended attempts (%s order) a figure's page reads no more rows or bytes than the whole list",
  checkDayReadBudget,
  120_000,
);
