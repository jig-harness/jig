// Scope: where an export must neither show more nor stop: rights that lie in
// several parts of a grant, damaged rows, long items, and what changes under it.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { itemEntries } from "../../packages/hub/src/adapters/viewer/export-rows.ts";
import { joined } from "../../packages/hub/src/core/viewer/access.ts";
import type {
  AccessPart,
  ViewerAccess,
} from "../../packages/hub/src/core/viewer/ports.ts";
import { HubStorageError } from "../../packages/hub/src/storage/connection.ts";
import type { AttemptRecord } from "../../packages/hub/src/storage/measurement/attempt-records.ts";
import {
  EXPORT_COLLECTIONS,
  EXPORT_ROUTES,
  type LeftOut,
} from "../../packages/protocol/src/hub-export.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { QUEUED_ISSUE, REVIEWED_PULL } from "./hub-live-size-fixture.ts";
import { nameOf, signedIn } from "./hub-oidc-fixture.ts";
import { NORTH, openTeams, teamGroup } from "./hub-teams-fixture.ts";
import {
  ask,
  bearer,
  frame,
  HOUR,
  issue,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import {
  keepIssue,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";
import {
  type Capabilities,
  BOTH,
  EVERYTHING,
  tokenOf,
  start,
  page,
  type Header,
  type Rows,
  exported,
  openBusy,
  DAMAGE,
} from "./hub-export-fixture.ts";

const ITEMS = ["work", "attempts", "results", "usage"] as const;

/** A token that Eve makes in her own session. */
async function exporter(
  hub: TestHub,
  groups: readonly string[],
  capabilities: Capabilities,
) {
  const eve = await signedIn(hub, "eve", groups);
  const issued = await ask(
    hub,
    "auth",
    "/feed/tokens/issue",
    eve.write,
    issue("exporter", { capabilities }),
  );
  expect(issued.status).toBe(200);
  return bearer(issued.payload.token);
}

test("an export covers only the repositories that its person may still export", async () => {
  using scratch = enrollmentScratch();
  // The group reads both repositories, and the person's own grant exports.
  await using scene = await openTeams(scratch, { grants: [NORTH] });
  const { hub } = scene;
  const allow = (repositories: readonly string[]) =>
    hub.admin.allowViewer({
      ...terms,
      viewer: nameOf("eve"),
      capabilities: ["work.read", "hub.export"],
      repositories,
    });
  await signedIn(hub, "eve", [NORTH.group]);
  await allow(BOTH);
  const headers = await exporter(
    hub,
    [NORTH.group],
    ["work.read", "hub.export"],
  );
  const repositories = async () =>
    new Set(
      (await exported(hub, headers, ["work"]))
        .of("work")
        .map((row) => row.repoId),
    );
  expect(await repositories()).toEqual(new Set(BOTH));
  await allow([WIDGETS.repoId]);
  expect(await repositories()).toEqual(new Set([WIDGETS.repoId]));
  // Without any repository nothing begins, and nothing is in the history.
  const before = hub.admin.exports().length;
  await allow([]);
  expect(await start(hub, headers, ["work"])).toEqual(
    refused(403, "outside-scope"),
  );
  expect(hub.admin.exports().length).toBe(before);
}, 60_000);

test("a grant of 500 repositories without health is exported, and names each", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  // 500 is the most that one grant may name.
  const repositories = [
    ...BOTH,
    ...Array.from({ length: 498 }, (_, n) => `sample/other-${n}`),
  ];
  const viewer = nameOf("eve");
  await hub.admin.allowViewer({
    ...terms,
    viewer,
    capabilities: ["work.read", "hub.export"],
    repositories,
  });
  const { headers } = await tokenOf(
    hub,
    viewer,
    ["work.read", "hub.export"],
    repositories,
  );
  const { payload } = await start(hub, headers);
  expect(payload).toMatchObject({
    withheld: [{ repositories: [...repositories].sort() }],
  });
  const reply = {
    kind: "export.start",
    v: 1,
    id: "reply",
    replyTo: "request",
    payload,
  };
  expect(EXPORT_ROUTES["export.start"].replies[0].check(reply)).toBe(true);
}, 60_000);

test("neither health nor the whole Hub is exported by adding a group's rights to one's own", async () => {
  // The group reads health and every machine, for the other repository.
  const group = teamGroup("watchers", {
    repositories: [SECRETS.repoId],
    capabilities: ["health.read", "fleet.read"],
    fleetScope: "all",
  });
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch, { grants: [group] });
  const { hub } = scene;
  const viewer = nameOf("eve");
  await signedIn(hub, "eve", [group.group]);
  await hub.admin.allowViewer({
    ...EVERYTHING,
    viewer,
    repositories: BOTH,
  });
  const headers = await exporter(hub, [group.group], EVERYTHING.capabilities);
  const { header } = await exported(hub, headers);
  expect(header.collections).toEqual(EXPORT_COLLECTIONS);
  // Now their own grant exports the first repository and sees no machine.
  await hub.admin.allowViewer({
    ...terms,
    viewer,
    capabilities: ["work.read", "hub.export"],
    repositories: [WIDGETS.repoId],
  });
  const before = hub.admin.exports().length;
  for (const collection of ["health", "settings", "teams"] as const)
    expect(await start(hub, headers, [collection])).toEqual(
      refused(403, "outside-scope"),
    );
  expect(hub.admin.exports().length).toBe(before);
  const { header: after, text } = await exported(hub, headers);
  expect(after.collections).toEqual(["work", "attempts", "results"]);
  for (const hidden of [SECRETS.repoId, ...Object.values(scene.ids)])
    expect(text).not.toContain(hidden);
}, 60_000);

test("a damaged row is left out by name, and all the rest is exported", async () => {
  using scratch = enrollmentScratch();
  const told: LeftOut[] = [];
  const { hub } = await openBusy(scratch, (one) => told.push(one));
  await using _hub = hub;
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "fleet.read",
    "hub.export",
  ]);
  const rowsOf = async () => {
    const { pages, leftOut } = await exported(hub, headers, ITEMS);
    return { rows: pages.flatMap(({ rows }) => rows), leftOut };
  };
  const whole = await rowsOf();
  expect(whole.leftOut).toEqual([]);
  // Each kind of damage is on a work item of its own, two of them neighbours.
  const items = whole.rows.flatMap(({ collection, row }) =>
    collection === "usage" && row.attempt === 2 ? [String(row.workId)] : [],
  );
  const damaged = Object.values(DAMAGE).map(
    ([statement, attempt]: readonly [string, number?], n) => {
      const workId = items[n && n * 3 - 2];
      assert(workId);
      storeWork(hub, (db) => {
        db.run("PRAGMA wal_autocheckpoint=0");
        expect(db.run(statement, [workId]).changes).toBeGreaterThan(0);
      });
      return { workId, ...(attempt === undefined ? {} : { attempt }) };
    },
  );
  const { rows, leftOut } = await rowsOf();
  expect(leftOut).toEqual(damaged);
  expect(told).toEqual(damaged);
  // Every other row is there, in its order. An item's own row stays too.
  expect(rows).toEqual(
    whole.rows.filter(({ collection, row }) => {
      const hurt = damaged.find(({ workId }) => workId === row.workId);
      return (
        collection === "work" ||
        !hurt ||
        (hurt.attempt !== undefined && row.attempt !== hurt.attempt)
      );
    }),
  );
}, 60_000);

test("an item whose newest attempt is damaged is left out by name, and all the rest is exported", async () => {
  using scratch = enrollmentScratch();
  const told: LeftOut[] = [];
  const { hub } = await openBusy(scratch, (one) => told.push(one));
  await using _hub = hub;
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "fleet.read",
    "hub.export",
  ]);
  const rowsOf = async () => {
    const { pages, leftOut } = await exported(hub, headers, ITEMS);
    return { rows: pages.flatMap(({ rows }) => rows), leftOut };
  };
  const whole = await rowsOf();
  let hurt: { workId: string; attempt: number } | undefined;
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    const found = db
      .query<{ workId: string; attempt: number }, []>(
        `SELECT work_id AS workId, max(attempt_no) AS attempt FROM attempt
         GROUP BY work_id HAVING attempt > 2 ORDER BY work_id`,
      )
      .get();
    assert(found);
    hurt = found;
    expect(
      db.run(
        `UPDATE effect SET target_body='{' WHERE work_id=? AND attempt_no=? AND effect_kind='launch'`,
        [found.workId, found.attempt],
      ).changes,
    ).toBe(1);
  });
  assert(hurt);
  const { workId, attempt } = hurt;
  const { rows, leftOut } = await rowsOf();
  // The names make the closing line say that the copy is not complete.
  expect(leftOut).toEqual([
    { workId, collection: "work" },
    { workId, attempt },
  ]);
  expect(told).toEqual(leftOut);
  // The attempts go oldest first, so those before the damaged one are there.
  expect(rows).toEqual(
    whole.rows.filter(
      ({ collection, row }) =>
        row.workId !== workId ||
        (collection !== "work" && row.attempt !== attempt),
    ),
  );
}, 60_000);

test("an item that no list can show is named by the last page", async () => {
  using scratch = enrollmentScratch();
  const told: LeftOut[] = [];
  const { hub } = await openBusy(scratch, (one) => told.push(one));
  await using _hub = hub;
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "fleet.read",
    "hub.export",
  ]);
  const rowsOf = async () => {
    const { pages, leftOut } = await exported(hub, headers, ITEMS);
    return { rows: pages.flatMap(({ rows }) => rows), leftOut };
  };
  const whole = await rowsOf();
  const listed = new Set(whole.rows.map(({ row }) => String(row.workId)));
  let workId = "";
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    // The Hub judged this one at no revision, so nothing stands in for its own.
    const judged = new Set(
      db
        .query<{ id: string }, []>("SELECT work_id AS id FROM work_order")
        .all()
        .map(({ id }) => id),
    );
    workId =
      [...listed].find((id) => id.startsWith("pull:") && !judged.has(id)) ?? "";
    assert(workId);
    const [, forge, repository, number] = workId.split(":");
    expect(
      db.run("UPDATE source_item SET evidence_rev=-1 WHERE p=? AND item=?", [
        `repo:${JSON.stringify([forge, repository])}`,
        JSON.stringify(["pull", Number(number)]),
      ]).changes,
    ).toBe(1);
  });
  const { rows, leftOut } = await rowsOf();
  expect(leftOut).toEqual([{ workId, collection: "work" }]);
  expect(told).toEqual(leftOut);
  expect(rows).toEqual(whole.rows.filter(({ row }) => row.workId !== workId));
}, 60_000);

test("a failure of the store is no damaged row, and ends the page", () => {
  const item = { workId: QUEUED_ISSUE } as Parameters<typeof itemEntries>[0];
  const failure = new HubStorageError("storage-error", "disk I/O error", {
    cause: new Error("disk I/O error"),
  });
  const broken = () => {
    throw failure;
  };
  expect(() => [
    ...itemEntries(item, broken, ["attempts"], {} as ViewerAccess, -1),
  ]).toThrow(failure);
});

test("somebody who sees only a team's machines gets no name of a runner", async () => {
  const seenBy = (...parts: AccessPart[]) =>
    ({ ...joined(parts), parts }) as unknown as ViewerAccess;
  const part = (fleetScope: AccessPart["fleetScope"]): AccessPart => ({
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read", "fleet.read", "hub.export"],
    fleetScope,
    visibleHostIds: ["north"],
  });
  const item = {
    workId: QUEUED_ISSUE,
    repoId: WIDGETS.repoId,
  } as Parameters<typeof itemEntries>[0];
  const read = () =>
    ({
      run: {
        attempt: 1,
        kind: "pickup",
        applied: { runner: "birch", model: "model-a" },
        streams: null,
        cost: { confirmed: null },
      },
      hostId: "north",
      terminal: null,
    }) as unknown as AttemptRecord;
  const text = (access: ViewerAccess) =>
    JSON.stringify([
      ...itemEntries(
        item,
        () => [{ attempt: 1, read }],
        ["attempts"],
        access,
        -1,
      ),
    ]);
  const team = text(seenBy(part("team-scoped")));
  expect(team).toContain("model-a");
  expect(team).not.toContain("birch");
  expect(text(seenBy(part("owned")))).not.toContain("birch");
  expect(text(seenBy(part("team-scoped"), part("all")))).toContain("birch");
});

test("a pull request of another repository is named only to whoever sees the machine there", () => {
  const part = (repoId: string, visibleHostIds: string[]): AccessPart => ({
    repositories: [repoId],
    capabilities: ["work.read", "fleet.read", "hub.export"],
    fleetScope: visibleHostIds.length ? "team-scoped" : "none",
    visibleHostIds,
  });
  const seenBy = (...parts: AccessPart[]) =>
    ({ ...joined(parts), parts }) as unknown as ViewerAccess;
  const item = {
    workId: QUEUED_ISSUE,
    repoId: WIDGETS.repoId,
  } as Parameters<typeof itemEntries>[0];
  const pull = { repo: SECRETS.repoId, number: 7 };
  const read = () =>
    ({
      run: {
        attempt: 1,
        kind: "pickup",
        applied: {},
        streams: null,
        cost: { confirmed: null },
        pull,
        merge: { ...pull, mergeSha: "c".repeat(40) },
      },
      hostId: "north",
      terminal: "completed",
    }) as unknown as AttemptRecord;
  const resultFor = (access: ViewerAccess) =>
    [
      ...itemEntries(
        item,
        () => [{ attempt: 1, read }],
        ["results"],
        access,
        -1,
      ),
    ]
      .flat()
      .map(({ sent }) => ("row" in sent ? sent.row.row : sent));
  const own = { workId: QUEUED_ISSUE, repoId: WIDGETS.repoId, attempt: 1 };
  const here = part(WIDGETS.repoId, ["north"]);
  expect(resultFor(seenBy(here, part(SECRETS.repoId, [])))).toEqual([
    { ...own, outcome: "completed" },
  ]);
  expect(resultFor(seenBy(here, part(SECRETS.repoId, ["north"])))).toEqual([
    {
      ...own,
      outcome: "completed",
      pullRepoId: SECRETS.repoId,
      pullNumber: 7,
      mergeSha: "c".repeat(40),
    },
  ]);
});

test("others work between any two attempts of an item, also where none has a row", () => {
  let reads = 0;
  const steps: number[] = [];
  const item = {
    workId: QUEUED_ISSUE,
    repoId: WIDGETS.repoId,
  } as Parameters<typeof itemEntries>[0];
  const attempts = Array.from({ length: 300 }, (_, index) => ({
    attempt: index + 1,
    read: () => {
      reads += 1;
      return {
        run: { attempt: index + 1, applied: {}, streams: null, cost: {} },
        hostId: "not-shown",
        terminal: "failed",
      } as unknown as AttemptRecord;
    },
  }));
  const access = {
    repositories: [WIDGETS.repoId],
    capabilities: ["work.read", "hub.export"],
    fleetScope: "none",
    visibleHostIds: [],
  } as unknown as ViewerAccess;
  let before = 0;
  for (const step of itemEntries(
    item,
    () => attempts,
    ["results"],
    access,
    -1,
  )) {
    expect(step).toEqual([]);
    steps.push(reads - before);
    before = reads;
  }
  expect(reads).toBe(300);
  expect(Math.max(...steps)).toBe(1);
  // A later page doesn't read again what an earlier one sent.
  reads = 0;
  for (const _step of itemEntries(
    item,
    () => attempts,
    ["attempts"],
    access,
    290 * 4 + 1,
  ));
  expect(reads).toBe(11);
});

test("a clock that was set back locks nobody out and revives no place", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer(EVERYTHING);
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "hub.export",
  ]);
  let place = "";
  for (let n = 0; n < 12; n++)
    place = ((await start(hub, headers)).payload as unknown as Header)
      .nextCursor;
  // A correction of some seconds ends nothing.
  scratch.advance(-30_000);
  expect(await page(hub, headers, place)).toMatchObject({ status: 200 });
  scratch.advance(-24 * HOUR);
  expect(await page(hub, headers, place)).toEqual(
    refused(400, "cursor-invalid"),
  );
  expect(await start(hub, headers)).toMatchObject({ status: 200 });
}, 60_000);

test("a restore ends every place in an export", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer(EVERYTHING);
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "hub.export",
  ]);
  const { nextCursor } = (await start(hub, headers))
    .payload as unknown as Header;
  await hub.restart(0, "restore");
  expect(await page(hub, headers, nextCursor)).toEqual(
    refused(400, "cursor-invalid"),
  );
}, 60_000);

test("what changes while a page is read ends that page", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer(EVERYTHING);
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "hub.export",
  ]);
  const { nextCursor } = (await start(hub, headers, ["work"]))
    .payload as unknown as Header;
  const { readViewer } = hub.hub;
  /** Do this once the rows were read and before they are sent. */
  const afterTheRead = (change: () => Promise<unknown>) =>
    Object.assign(hub.hub, {
      readViewer: async (...args: Parameters<typeof readViewer>) => {
        const read = await readViewer(...args);
        await change();
        return read;
      },
    });
  afterTheRead(() => hub.hub.purgeMeasurements(WIDGETS));
  expect(await page(hub, headers, nextCursor)).toEqual(
    refused(503, "hub-busy"),
  );
  afterTheRead(() =>
    hub.admin.allowViewer({ ...EVERYTHING, repositories: [WIDGETS.repoId] }),
  );
  expect(await page(hub, headers, nextCursor)).toEqual(
    refused(403, "grant-changed"),
  );
}, 60_000);

test("new work that sorts first sends no row twice", async () => {
  using scratch = enrollmentScratch();
  const { hub } = await openBusy(scratch);
  await using _hub = hub;
  const { headers } = await tokenOf(hub, terms.viewer, [
    "work.read",
    "health.read",
    "hub.export",
  ]);
  const begun = (await start(hub, headers, ["work", "attempts", "usage"]))
    .payload as unknown as Header;
  const sent: string[] = [];
  let added = 0;
  for (let cursor: string | null = begun.nextCursor; cursor; ) {
    const read = await page(hub, headers, cursor);
    expect(read).toMatchObject({ status: 200 });
    const { rows, nextCursor } = read.payload as unknown as Rows;
    sent.push(
      ...rows.map(({ collection, row }) =>
        [collection, row.workId, row.attempt].join(" "),
      ),
    );
    cursor = nextCursor;
    // A whole page of the list moves on, with what was sent of it.
    for (const last = added + 40; added < last && added < 80; added++)
      await keepIssue(
        hub,
        `issue:github.com:1001:0${100 + added}`,
        scratch.clock.now() - 1_000,
      );
  }
  expect(added).toBe(80);
  expect(sent.length).toBeGreaterThan(400);
  expect(new Set(sent).size).toBe(sent.length);
}, 60_000);

test("a team that goes between two pages takes no other one along", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer(EVERYTHING);
  const { headers } = await tokenOf(hub, terms.viewer, EVERYTHING.capabilities);
  // Long group values reach the limit in bytes before the 200 rows.
  const names = Array.from({ length: 80 }, (_, n) => `team-${100 + n}`);
  for (const teamId of names)
    await hub.admin.setTeam({
      teamId,
      groups: Array.from({ length: 20 }, (_, n) =>
        `${teamId}-${n}-`.padEnd(256, "\u754c"),
      ).sort(),
      hostIds: [],
      actor: "operator",
    });
  const teamsAt = async (cursor: string) =>
    (await page(hub, headers, cursor)).payload as unknown as Rows;
  const { nextCursor } = (await start(hub, headers, ["teams"]))
    .payload as unknown as Header;
  const first = await teamsAt(nextCursor);
  expect(first.rows.length).toBeLessThan(names.length);
  await hub.admin.removeTeam({ teamId: "team-100", actor: "operator" });
  const second = await teamsAt(first.nextCursor ?? "");
  expect([...first.rows, ...second.rows].map(({ row }) => row.team)).toEqual(
    names,
  );
}, 60_000);

test("damage of a repository that the reader does not see shows nowhere", async () => {
  using scratch = enrollmentScratch();
  const told: LeftOut[] = [];
  const { hub } = await openBusy(scratch, (one) => told.push(one));
  await using _hub = hub;
  const { headers } = await tokenOf(
    hub,
    terms.viewer,
    ["work.read", "health.read", "fleet.read", "hub.export"],
    [WIDGETS.repoId],
  );
  const write = (statement: string, workId: string) =>
    storeWork(hub, (db) => {
      db.run("PRAGMA wal_autocheckpoint=0");
      expect(db.run(statement, [workId]).changes).toBeGreaterThan(0);
    });
  await hub.waitForFirstConnectorSweep();
  // One issue was also offered on the other repository.
  write(
    `UPDATE offer SET payload=json_set(payload,'$.inputs[1]',
      json_object('partition','repo:["github.com","1002"]','target','x')) WHERE work_id=?`,
    QUEUED_ISSUE,
  );
  // Another one opened its pull request there, and an attempt worked on that.
  const opened = `issue:github.com:1001:${REVIEWED_PULL}`;
  const pull = `pull:github.com:1002:${REVIEWED_PULL}`;
  write(
    `UPDATE offer SET payload=replace(payload,'[\\"github.com\\",\\"1001\\",\\"work/',
      '[\\"github.com\\",\\"1002\\",\\"work/') WHERE work_id=?`,
    opened,
  );
  write(
    `UPDATE effect SET target_body=json_set(target_body,'$.repo','${SECRETS.repoId}')
      WHERE work_id=? AND effect_kind IN ('git.push','forge.write')`,
    opened,
  );
  const own = `pull:github.com:1001:${REVIEWED_PULL}`;
  for (const table of ["work_order", "offer", "attempt", "effect"])
    write(`UPDATE ${table} SET work_id='${pull}' WHERE work_id=?`, own);
  const rowsOf = async () => {
    const { pages } = await exported(hub, headers, ITEMS);
    return pages.flatMap(({ rows }) => rows);
  };
  const whole = await rowsOf();
  expect(
    whole.filter(
      ({ collection, row }) =>
        collection === "attempts" && row.workId === opened,
    ).length,
  ).toBe(3);
  write(DAMAGE["the evidence of a launch"][0], QUEUED_ISSUE);
  write(
    `UPDATE effect SET evidence='{' WHERE work_id=? AND effect_kind='launch'`,
    pull,
  );
  expect(await rowsOf()).toEqual(whole);
  expect(told).toEqual([]);
}, 60_000);

test("an export leaves the machines on its person's own page as they are", async () => {
  const group = teamGroup("watchers", {
    repositories: BOTH,
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  });
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch, { grants: [group] });
  const { hub } = scene;
  await signedIn(hub, "eve", [group.group]);
  const allow = (repositories: readonly string[]) =>
    hub.admin.allowViewer({
      ...terms,
      viewer: nameOf("eve"),
      capabilities: ["hub.export"],
      repositories,
    });
  await allow(BOTH);
  const headers = await exporter(
    hub,
    [group.group],
    ["work.read", "health.read", "fleet.read", "hub.export"],
  );
  await allow([WIDGETS.repoId]);
  // Whose repositories a machine's last day is read for, and then kept.
  const read = new Set<number>();
  const { hostMetrics24h } = hub.hub;
  Object.assign(hub.hub, {
    hostMetrics24h: (...asked: Parameters<typeof hostMetrics24h>) => {
      read.add(
        new Set(asked[0].parts?.flatMap((part) => part.repositories)).size,
      );
      return hostMetrics24h(...asked);
    },
  });
  await exported(hub, headers, ["health"]);
  expect([...read]).toEqual([1]);
  read.clear();
  await ask(
    hub,
    "feed",
    "/feed/fleet/hosts",
    headers,
    frame("host.capacity", {}),
  );
  expect([...read]).toEqual([2]);
}, 60_000);
