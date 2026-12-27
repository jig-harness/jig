import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  allOpenedPulls,
  openedPullsInParts,
  READ_PART,
} from "../../packages/hub/src/storage/publication.ts";
import { completeWorkRead } from "../../packages/hub/src/storage/work-read-rows.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  LIVE_ITEMS,
  QUEUED_ISSUE,
  REVIEWED_PULL,
  seedLiveSize,
} from "./hub-live-size-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import {
  keepIssue,
  keepPull,
  openWork,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

const page = {
  ...asAlice,
  "x-jig-active-work": "1",
  "x-jig-work-rounds": "1",
  "x-jig-work-identity": "1",
  "x-jig-work-outside": "1",
  "x-jig-inbox-replaced": "1",
};

/** Count the statements that run, the rows they give, the most rows that one of
 * them gives, and the most statements that run before the event loop gets a
 * turn. */
function countStatements() {
  const none = { statements: 0, rows: 0, largestRead: 0, largestPiece: 0 };
  const count = { ...none };
  let piece = 0;
  const wrapped = new WeakSet<object>();
  type Statement = ReturnType<Database["prepare"]>;
  const ran = () => {
    count.statements += 1;
    piece += 1;
    count.largestPiece = Math.max(count.largestPiece, piece);
  };
  const gave = (rows: number) => {
    count.rows += rows;
    count.largestRead = Math.max(count.largestRead, rows);
  };
  const counted = (statement: Statement) => {
    if (wrapped.has(statement)) return statement;
    wrapped.add(statement);
    for (const name of ["all", "values", "get", "run"] as const) {
      const run = statement[name];
      statement[name] = ((...values: never[]) => {
        ran();
        const found: unknown = run.apply(statement, values);
        if (name !== "run")
          gave(Array.isArray(found) ? found.length : found ? 1 : 0);
        return found;
      }) as never;
    }
    const { iterate } = statement;
    statement.iterate = function* (...values: never[]) {
      ran();
      let rows = 0;
      for (const row of iterate.apply(statement, values)) {
        rows += 1;
        yield row;
      }
      gave(rows);
    } as never;
    return statement;
  };
  const { prepare, query } = Database.prototype;
  const spies = [
    spyOn(Database.prototype, "prepare").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof prepare>
    ) {
      return counted(prepare.apply(this, args));
    } as typeof prepare),
    spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      ...args: Parameters<typeof query>
    ) {
      return counted(query.apply(this, args) as Statement);
    } as typeof query),
  ];
  let next = setImmediate(function turn() {
    piece = 0;
    next = setImmediate(turn);
  });
  return {
    async during<T>(read: () => Promise<T>) {
      Object.assign(count, none);
      piece = 0;
      const answer = await read();
      return { answer, ...count };
    },
    [Symbol.dispose]: () => {
      clearImmediate(next);
      for (const spy of spies) spy.mockRestore();
    },
  };
}

test("at the size of a busy hub, a small change costs an open page few statements", async () => {
  using scratch = enrollmentScratch();
  // Before the hub opens its connections, so that each is counted.
  using counted = countStatements();
  await using hub = await openWork(scratch);
  seedLiveSize(hub, scratch.clock.now());
  await hub.admin.allowViewer({
    ...terms,
    repositories: [WIDGETS.repoId, SECRETS.repoId],
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const call = async (
    path: string,
    kind: Parameters<typeof frame>[0],
    payload: object,
  ) => {
    const { answer, ...cost } = await counted.during(() =>
      ask(hub, "feed", path, page, frame(kind, payload)),
    );
    expect(answer.status).toBe(200);
    return {
      payload: answer.payload as unknown as Record<string, unknown>,
      ...cost,
    };
  };
  const snapshot = await call("/feed/snapshot", "viewer.snapshot", {
    views: ["work", "merge", "inbox", "health"],
    limit: 200,
  });
  // The two records of the small fixture are open work as well.
  expect(snapshot.payload.page).toMatchObject({
    totalEstimate: LIVE_ITEMS + 1,
  });
  let { cursor } = snapshot.payload;
  const changed = async () => {
    const changes = await call("/feed/changes", "viewer.changes", {
      cursor,
      waitMs: 0,
    });
    cursor = changes.payload.cursor ?? cursor;
    const list = await call("/feed/work/list", "work.list", {
      filter: {},
      limit: 50,
    });
    return { changes, list };
  };
  await changed();
  await changed();

  await keepIssue(hub, QUEUED_ISSUE, scratch.clock.now() + 1, { title: "New" });
  const issue = await changed();
  expect(JSON.stringify(issue.changes.payload.updates)).toContain(QUEUED_ISSUE);

  await keepPull(hub, scratch.clock.now() + 2, undefined, {
    facts: { prNumber: REVIEWED_PULL, title: "New" },
    closes: [`issue:github.com:1001:${REVIEWED_PULL}`],
  });
  const pull = await changed();
  expect(JSON.stringify(pull.changes.payload.updates)).toContain(
    `pull:github.com:1001:${REVIEWED_PULL}`,
  );

  const deliveries = await call(
    "/feed/health/deliveries",
    "health.deliveries",
    { days: 14 },
  );
  // Each bound leaves some room. Before, a pull request's change cost 12,388
  // statements, a list 2,272, and the deliveries came in one piece of 20,841
  // with every opening in one read.
  const cost = {
    issueChange: issue.changes.statements,
    pullChange: pull.changes.statements,
    list: Math.max(issue.list.statements, pull.list.statements),
    rows: Math.max(
      issue.changes.rows,
      pull.changes.rows,
      issue.list.rows,
      pull.list.rows,
    ),
    deliveriesPiece: deliveries.largestPiece,
    deliveriesRead: deliveries.largestRead,
  };
  const bounds = {
    issueChange: 1_000,
    pullChange: 1_100,
    list: 1_000,
    rows: 15_000,
    deliveriesPiece: 2_500,
    deliveriesRead: 1_000,
  };
  const over = Object.entries(cost).filter(
    ([what, n]) => n > bounds[what as keyof typeof bounds],
  );
  expect(over).toEqual([]);

  // Read in parts, the openings are the same and in the same order.
  using file = new Database(hub.config.databasePath, {
    readonly: true,
    safeIntegers: true,
  });
  const db = drizzle({ client: file }) as unknown as Queries;
  const opened = allOpenedPulls(db);
  expect(opened.length).toBeGreaterThan(2 * READ_PART);
  expect(completeWorkRead(openedPullsInParts(db))).toEqual(opened);
}, 120_000);
