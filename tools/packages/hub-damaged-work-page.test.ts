// Scope: the whole answer of the Work page over HTTP on a busy Hub, for a person
// who also sees Health and the machines, while one item has a damaged record.
import { expect, test } from "bun:test";
import { accountHealth } from "../../packages/hub/src/adapters/viewer/account-budgets.ts";
import { isWorkIn } from "../../packages/hub/src/adapters/viewer/host-capacity.ts";
import {
  DamagedDatabase,
  HubStorageError,
} from "../../packages/hub/src/storage/connection.ts";
import { HIDDEN, SEEN, seed } from "../design/hub-damaged-work-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { EVERYTHING, openBusy } from "./hub-export-fixture.ts";
import { asAlice, ask, frame } from "./hub-viewer-requests.ts";
import { storeWork } from "./hub-work-fixture.ts";

const page = {
  ...asAlice,
  "x-jig-work-rounds": "1",
  "x-jig-work-identity": "1",
  "x-jig-work-outside": "1",
  "x-jig-inbox-replaced": "1",
};
const damaged = new HubStorageError(
  "invalid-database",
  "invalid stored Hub item presence",
);

test("the page with Health and the machines shows every item while one is damaged", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openBusy(scratch);
  await using _hub = hub;
  const read = async (path: string, message: object, headers = {}) => {
    const { status, payload } = await ask(
      hub,
      "feed",
      path,
      { ...page, ...headers },
      message,
    );
    const { rows, items } = payload as unknown as Record<
      "rows" | "items",
      { workId: string; reason?: string }[] | undefined
    >;
    return { status, rows: rows ?? items ?? [] };
  };
  // Every row in one page: the plain one shows running work first.
  const query = { views: ["work", "merge", "inbox", "health"], limit: 200 };
  const everything = async () => [
    await read("/feed/snapshot", frame("viewer.snapshot", query)),
    await read("/feed/snapshot", frame("viewer.snapshot", query), {
      "x-jig-active-work": "1",
    }),
    await read(
      "/feed/work/list",
      frame("work.list", {
        limit: 100,
        sort: [{ field: "priority", direction: "asc" }],
      }),
    ),
  ];
  const before = await everything();
  for (const { status, rows } of before) {
    expect(status).toBe(200);
    expect(rows.length).toBeGreaterThan(20);
  }
  const ids = ({ rows }: (typeof before)[number]) =>
    rows.map(({ workId }) => workId).sort();
  const [first] = before;
  const workId = first && ids(first).find((id) => id.startsWith("issue:"));
  if (!workId) throw new Error("the page has no issue");
  const item = JSON.stringify(workId.split(":").slice(2));
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    expect(
      db.run("UPDATE source_item SET presence='{' WHERE item=?", [item])
        .changes,
    ).toBe(1);
  });
  const found = await everything();
  for (const [n, is] of found.entries()) {
    expect(is.status).toBe(200);
    expect(ids(is)).toEqual(ids(before[n] as typeof is));
    for (const { workId: id, reason } of is.rows)
      expect([
        id,
        reason?.includes("can't read a stored record") ?? false,
      ]).toEqual([id, id === workId]);
  }
}, 60_000);

const health = { views: ["work", "merge", "inbox", "health"], limit: 200 };

for (const isHidden of [false, true])
  test(`Health takes no page away while a launch with an unknown outcome can't be read${isHidden ? ", nor does a hidden one" : ""}`, async () => {
    using scratch = enrollmentScratch();
    const { hub } = await openBusy(scratch);
    await using _hub = hub;
    await hub.admin.allowViewer({ ...EVERYTHING, repositories: [SEEN.repoId] });
    const look = async () => {
      const found = [];
      for (const headers of [{}, { "x-jig-active-work": "1" }]) {
        const { status, payload } = await ask(
          hub,
          "feed",
          "/feed/snapshot",
          { ...page, ...headers },
          frame("viewer.snapshot", health),
        );
        const { rows = [], health: said } = payload as unknown as {
          rows?: { workId: string; reason?: string }[];
          health?: { quarantineActive: boolean };
        };
        found.push({
          status,
          ids: rows.map(({ workId }) => workId).sort(),
          marked: rows.flatMap(({ workId, reason }) =>
            reason?.includes("can't read a stored record") ? [workId] : [],
          ),
          quarantined: said?.quarantineActive,
        });
      }
      return found;
    };
    let id = "";
    storeWork(hub, (db) => {
      db.run("PRAGMA wal_autocheckpoint=0");
      if (isHidden) seed({ db } as never, [9_001], HIDDEN);
      const of = isHidden
        ? "e.work_id LIKE 'issue:github.com:1002:%'"
        : "a.terminal IS NULL AND e.work_id LIKE 'issue:%'";
      const found = db
        .query<{ id: string; reservation: string }, []>(
          `SELECT e.work_id AS id,e.reservation FROM effect AS e
            JOIN attempt AS a USING (p,work_id,attempt_no)
            WHERE e.effect_kind='launch' AND ${of} ORDER BY e.reservation DESC LIMIT 1`,
        )
        .get();
      if (!found) throw new Error("the Hub has no such launch");
      id = found.id;
      db.run("UPDATE effect SET status='escalated' WHERE reservation=?", [
        found.reservation,
      ]);
    });
    const before = await look();
    for (const { status, ids, marked, quarantined } of before)
      expect([status, ids.includes(id), marked, quarantined]).toEqual([
        200,
        !isHidden,
        [],
        false,
      ]);
    storeWork(hub, (db) => {
      db.run("PRAGMA wal_autocheckpoint=0");
      expect(
        db.run(
          "UPDATE effect SET evidence='{\"startedAtMs\":17 marked' WHERE status='escalated'",
        ).changes,
      ).toBe(1);
    });
    expect(await look()).toEqual(
      before.map((is) => ({
        ...is,
        marked: isHidden ? [] : [id],
        quarantined: true,
      })),
    );
  }, 60_000);

test("a page and a list with review rounds stand while an offer behind a pull request can't be read", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openBusy(scratch);
  await using _hub = hub;
  type Shown = { workId: string; reason?: string; reviewRounds?: object };
  const look = async () => {
    const asked = [
      ["/feed/snapshot", frame("viewer.snapshot", health), {}],
      [
        "/feed/snapshot",
        frame("viewer.snapshot", health),
        { "x-jig-active-work": "1" },
      ],
      ["/feed/work/list", frame("work.list", { limit: 100 }), {}],
    ] as const;
    const found: Shown[][] = [];
    for (const [path, message, headers] of asked) {
      const { status, payload } = await ask(
        hub,
        "feed",
        path,
        { ...page, ...headers },
        message,
      );
      expect(status).toBe(200);
      const { rows, items } = payload as unknown as Record<string, Shown[]>;
      found.push(rows ?? items ?? []);
    }
    return found;
  };
  const before = await look();
  // The rounds of a page are read for all its pull requests together.
  const isMeasured = ({ reviewRounds }: Shown) => reviewRounds !== undefined;
  expect(before[2]?.some(isMeasured)).toBe(true);
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    const opened = db
      .query<{ opener: string; pull: string }, []>(
        `SELECT work_id AS opener,'pull:github.com:1001:'||json_extract(evidence,'$.appliedProof.forgeRecordId') AS pull
          FROM effect WHERE effect_kind='forge.write' AND status='confirmed-applied'`,
      )
      .all()
      .find(({ pull }) => before[2]?.some(({ workId }) => workId === pull));
    if (!opened) throw new Error("the list has no pull request of an attempt");
    db.run("UPDATE offer SET payload='{' WHERE work_id=?", [opened.opener]);
  });
  for (const [n, rows] of (await look()).entries())
    for (const row of before[n] ?? []) {
      const is = rows.find(({ workId }) => workId === row.workId);
      if (!is?.reason?.includes("can't read a stored record"))
        expect(is).toEqual(row);
    }
}, 60_000);

test("a damaged item leaves no count of the waits too low, and counts as work where it is", () => {
  const waiting = (workItem: () => unknown) =>
    accountHealth(
      {
        accountReports: () => [
          {
            hostId: "h",
            reportedAtMs: 1,
            accounts: [],
            waits: [{ workId: "issue:github.com:1:1", untilMs: 9 }],
          },
        ],
        workItem,
        pendingOfferHosts: () => ["h"],
        enrollments: () => [],
        evaluatedCapacityWaits: () => [],
      } as never,
      {} as never,
      [{ repositoryId: "1", repoId: "sample/widgets" }],
      false,
      2,
    );
  const healthy = {
    open: true,
    controls: [],
    item: { repositoryId: "1" },
  };
  expect(waiting(() => healthy)).toMatchObject({
    capacityWaitUntilMs: 9,
    capacityWait: { items: 1 },
  });
  const failing = (error: Error) => () => {
    throw error;
  };
  expect(waiting(failing(damaged))).toEqual({
    degradedSources: ["work:unreadable-record"],
  });
  const isIn = (error: Error) => () =>
    isWorkIn({ workItem: failing(error) }, "issue:github.com:1:1", ["1"]);
  expect(isIn(damaged)()).toBe(true);
  for (const error of [
    new TypeError("a mistake"),
    new DamagedDatabase("database disk image is malformed"),
  ]) {
    expect(() => waiting(failing(error))).toThrow(error);
    expect(isIn(error)).toThrow(error);
  }
});
