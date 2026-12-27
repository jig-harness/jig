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
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { openWork, SECRETS, WIDGETS } from "./hub-work-fixture.ts";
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
