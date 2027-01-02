// Scope: what an open Work page is told over HTTP while the record that links an
// issue to its pull request is damaged: the offer behind the pull request, its
// handover, or the write that opened it, which every item shares; or while a
// record is damaged that says when a page has to look again. Time goes on before
// every question, as it does for a person: a page whose clock stands still is
// asked less.
import { expect, test } from "bun:test";
import { browser } from "../../packages/app/src/__tests__/binding.ts";
import { until } from "../../packages/app/src/__tests__/live-viewer-fixture.ts";
import { LiveViewer } from "../../packages/app/src/live-viewer.ts";
import { ViewerProtocol } from "../../packages/app/src/protocol.ts";
import type { KeptView } from "../../packages/app/src/view-store.ts";
import { REPAIR_READ_BOUND_MS } from "../../packages/hub/src/drives/round.ts";
import {
  enrollmentScratch,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  keepPull,
  MINUTE,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const page = {
  ...asAlice,
  "x-jig-work-identity": "1",
  "x-jig-work-outside": "1",
  "x-jig-inbox-replaced": "1",
};
/** How long after the last question the next one comes. */
const LATER = [1, MINUTE, REPAIR_READ_BOUND_MS + 1];
type Row = { workId: string; title?: string; reason?: string };
const forms = [{}, { "x-jig-active-work": "1" }].flatMap((active) => [
  active,
  { ...active, "x-jig-work-rounds": "1" },
]);
const isMarked = ({ reason }: Row) =>
  reason?.includes("can't read a stored record") ?? false;
const idsOf = (repository: typeof WIDGETS) => ({
  opener: `issue:${FORGE}:${repository.repositoryId}:21`,
  opened: `pull:${FORGE}:${repository.repositoryId}:31`,
  keeper: `issue:${FORGE}:${repository.repositoryId}:22`,
  handed: `pull:${FORGE}:${repository.repositoryId}:32`,
});

const write = (hub: TestHub, text: string) =>
  storeWork(hub, (db) => {
    db.run("PRAGMA wal_autocheckpoint=0");
    db.run(text);
  });

/** In each repository a pull request that an attempt on an issue opened, and one
 * that was handed over for another issue. Only those records link them. */
async function openPairs(scratch: Scratch) {
  const hub = await openWork(scratch);
  const at = scratch.clock.now() - MINUTE;
  for (const repository of [WIDGETS, SECRETS]) {
    const { repositoryId, repoId } = repository;
    const { opener, keeper } = idsOf(repository);
    for (const id of [opener, keeper]) await keepIssue(hub, id, at);
    for (const prNumber of [31, 32])
      await keepPull(hub, at, undefined, { facts: { prNumber }, repository });
    const host = "d".repeat(32);
    const json = (value: object) => `'${JSON.stringify(value)}'`;
    const branch = {
      kind: "branch",
      id: JSON.stringify([FORGE, repositoryId, "jig/31"]),
    };
    const input = {
      partition: `tracker:${FORGE}`,
      target: JSON.stringify([repositoryId, "21"]),
    };
    const takeover = {
      ...{ version: 1, repo: repoId, branch: "person/32", baseBranch: "main" },
      ...{ issue: keeper, actor: "person" },
    };
    for (const text of [
      `INSERT INTO work_order VALUES ('work','${opener}','${opener}',1,1,NULL,1,'{}')`,
      `INSERT INTO offer VALUES ('work','offer-${opener}','${host}','boot','${opener}',1,1,'claimed',${at},${json({ targets: [branch], inputs: [input] })})`,
      `INSERT INTO attempt VALUES ('work','${opener}',1,'${host}','boot',1,'lease-${opener}',${at},NULL,NULL,'completed',${at})`,
      `INSERT INTO attempt_recovery VALUES ('work','${opener}',1,'offer-${opener}',1)`,
      `INSERT INTO effect VALUES ('work','open-${opener}','${opener}',1,'${repositoryId.padStart(32, "0")}','forge.write',
        ${json({ action: "pr-open", repo: repoId, branch: "jig/31", headBranch: "jig/31", baseBranch: "main" })},'digest',1,'confirmed-applied',
        ${json({ appliedProof: { forgeRecordId: "31" } })},${at})`,
      `INSERT INTO event_record VALUES ('repo:["${FORGE}","${repositoryId}"]','pull-takeover','["pull",32]',1,'${keeper}',${at},${json(takeover)})`,
    ])
      write(hub, text);
  }
  return hub;
}

/** Break one record of a repository. What comes back puts it right again. */
function breakRecord(
  hub: TestHub,
  [table, column]: readonly [string, string],
  repository = WIDGETS,
) {
  const { opener } = idsOf(repository);
  const where =
    table === "event_record"
      ? `family='pull-takeover' AND p='repo:["${FORGE}","${repository.repositoryId}"]'`
      : `work_id='${opener}'`;
  const set = (value: string) =>
    write(hub, `UPDATE ${table} SET ${column}=${value} WHERE ${where}`);
  set(`'{ broken' || ${column}`);
  return () => set(`substr(${column},9)`);
}

/** What the page in each of its four forms is told from the place it keeps. */
async function openPages(hub: TestHub, { advance }: Scratch) {
  const asked = { views: ["work", "merge", "inbox"], limit: 200 };
  const load = async (headers: object) => {
    const { status, payload } = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      { ...page, ...headers },
      frame("viewer.snapshot", asked),
    );
    expect(status).toBe(200);
    return payload as unknown as { cursor: string; rows: Row[] };
  };
  const changes = async (headers: object, cursor: string) => {
    const { status, payload } = await ask(
      hub,
      "feed",
      "/feed/changes",
      { ...page, ...headers },
      frame("viewer.changes", { cursor, waitMs: 0 }),
    );
    const {
      updates,
      cursor: next,
      code,
    } = payload as unknown as {
      updates?: Row[];
      cursor?: string;
      code?: string;
    };
    return { status, code, rows: updates ?? [], cursor: next ?? "" };
  };
  const kept: string[] = [];
  for (const headers of forms) {
    const { cursor, rows } = await load(headers);
    expect(rows.filter(isMarked)).toEqual([]);
    kept.push(cursor);
  }
  const each = <T>(run: (headers: object, n: number) => Promise<T>) =>
    forms.reduce<Promise<T[]>>(
      async (found, headers, n) => [...(await found), await run(headers, n)],
      Promise.resolve([]),
    );
  return {
    /** As often as it asks, also once it was loaded again. */
    told(afterMs: number, from: readonly string[] = kept) {
      advance(afterMs);
      return each((headers, n) => changes(headers, from[n] ?? ""));
    },
    loaded: () => each(load),
  };
}

const change = (hub: TestHub, id: string, atMs: number, title: string) => {
  const repository = id.includes(":1002:") ? SECRETS : WIDGETS;
  const prNumber = Number(id.split(":").at(-1));
  return id.startsWith("pull:")
    ? keepPull(hub, atMs, undefined, { facts: { prNumber, title }, repository })
    : keepIssue(hub, id, atMs, { title });
};

const OFFER = ["offer", "payload"] as const;
const HANDOVER = ["event_record", "body"] as const;

for (const [name, record, ends] of [
  ["the offer that led to", OFFER, ["opener", "opened"]],
  ["the handover of", HANDOVER, ["keeper", "handed"]],
] as const)
  test(`an open page goes on while ${name} a pull request can't be read, and then gets what it missed`, async () => {
    using scratch = enrollmentScratch();
    const hub = await openPairs(scratch);
    await using _hub = hub;
    const pages = await openPages(hub, scratch);
    const pair = ends.map((end) => idsOf(WIDGETS)[end]);
    const repair = breakRecord(hub, record);
    let after: string[] = [];
    for (const [n, id] of pair.entries()) {
      const at = scratch.clock.now() + n;
      await change(hub, id, at, `Changed ${id}`);
      for (const ms of LATER) {
        const told = await pages.told(ms);
        expect(told.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
        for (const { rows } of told)
          expect(pair).toEqual(
            expect.arrayContaining(rows.map(({ workId }) => workId)),
          );
        for (const { rows } of told.slice(0, 2))
          expect(rows).toContainEqual(
            expect.objectContaining({ workId: id, title: `Changed ${id}` }),
          );
        expect(told.some(({ rows }) => rows.some(isMarked))).toBe(true);
        after = told.map(({ cursor }) => cursor);
      }
      await pages.loaded();
    }
    repair();
    // From the place kept before all this, and from the one kept during it.
    const loaded = await pages.loaded();
    const whole = async (from?: readonly string[]) => {
      for (const ms of LATER) {
        const told = await pages.told(ms, from);
        const fresh = await pages.loaded();
        for (const [n, { status, rows }] of told.entries()) {
          expect(status).toBe(200);
          const shown = fresh[n]?.rows.filter(({ workId }) =>
            pair.includes(workId),
          );
          expect(shown?.length).toBeGreaterThan(0);
          expect(rows.filter(isMarked)).toEqual([]);
          for (const row of shown ?? []) expect(rows).toContainEqual(row);
        }
      }
    };
    expect(loaded.some(({ rows }) => rows.some(isMarked))).toBe(false);
    await whole();
    for (const [n, id] of pair.entries())
      await change(hub, id, scratch.clock.now() + 10 + n, "Changed again");
    await whole(after);
  }, 60_000);

test("an open page is told nothing of damaged links in a repository that its reader may not see", async () => {
  using scratch = enrollmentScratch();
  const hub = await openPairs(scratch);
  await using _hub = hub;
  const pages = await openPages(hub, scratch);
  for (const record of [OFFER, HANDOVER]) breakRecord(hub, record, SECRETS);
  for (const id of Object.values(idsOf(SECRETS)))
    await change(hub, id, scratch.clock.now(), "Changed");
  for (const ms of LATER)
    for (const { status, rows } of await pages.told(ms))
      expect([status, rows]).toEqual([200, []]);
}, 60_000);

for (const repository of [WIDGETS, SECRETS])
  test(`an open page goes on while no record in ${repository.repoId} that says when to look again can be read`, async () => {
    using scratch = enrollmentScratch();
    const hub = await openPairs(scratch);
    await using _hub = hub;
    const pages = await openPages(hub, scratch);
    const { opener, opened } = idsOf(repository);
    const own = `repo:["${FORGE}","${repository.repositoryId}"]`;
    for (const [partition, family, entity] of [
      [own, "pull-readiness", '["pull",31]'],
      [own, "readiness-attempt", '["pull",31]'],
      [own, "round-standing-wait", '["pull",31]'],
      ["work", "followup-wait", opened],
    ])
      write(
        hub,
        `INSERT INTO event_record VALUES ('${partition}','${family}','${entity}',1000,'b',${scratch.clock.now()},'{ broken')`,
      );
    const healthy = idsOf(WIDGETS).handed;
    for (const ms of LATER) {
      const title = `Changed before ${ms}`;
      await change(hub, healthy, scratch.clock.now(), title);
      for (const { status, rows } of await pages.told(ms)) {
        expect([ms, status]).toEqual([ms, 200]);
        expect(rows).toContainEqual(
          expect.objectContaining({ workId: healthy, title }),
        );
        expect(rows.filter(isMarked)).toEqual([]);
      }
      // A page that is loaded now shows the damaged one, and only as such.
      for (const { rows } of await pages.loaded()) {
        const marked = rows.filter(isMarked).map(({ workId }) => workId);
        if (repository === SECRETS) expect(marked).toEqual([]);
        else {
          expect(marked).toContain(opened);
          expect([opener, opened]).toEqual(expect.arrayContaining(marked));
        }
      }
    }
  }, 60_000);

/** Whole JSON, at a time that no clock gives. */
const AT_NO_TIME = JSON.stringify({
  args: { expectedInboxId: "one-more-round:x" },
  attempt: 0,
  recordedAtMs: 2 ** 53,
});

/** Pull request 31 has this request for one more round, and pays for it alone. */
async function holdsBackNoOther(body: string, disposition: string) {
  using scratch = enrollmentScratch();
  const hub = await openPairs(scratch);
  await using _hub = hub;
  const pages = await openPages(hub, scratch);
  const { opened, handed } = idsOf(WIDGETS);
  const own = JSON.stringify([
    `repo:["${FORGE}","${WIDGETS.repositoryId}"]`,
    '["pull",31]',
  ]);
  for (const text of [
    `INSERT INTO work_order VALUES ('work','${opened}','${own}',1,1,NULL,1,'{}')`,
    `INSERT INTO control_request VALUES ('work','again','${opened}','retry','person',1,'${body}',${disposition})`,
  ])
    write(hub, text);
  await change(hub, handed, scratch.clock.now(), "Changed");
  for (const ms of LATER)
    for (const { status, rows } of await pages.told(ms)) {
      expect([ms, status]).toEqual([ms, 200]);
      expect(rows).toContainEqual(
        expect.objectContaining({ workId: handed, title: "Changed" }),
      );
      for (const { workId } of rows.filter(isMarked))
        expect(workId).toBe(opened);
    }
  // A page that is opened now shows the others too, and so does the list.
  const headers = { ...page, ...asAlice };
  const query = { views: ["work", "merge", "inbox"], limit: 200 };
  for (const { status, payload } of [
    await ask(
      hub,
      "feed",
      "/feed/snapshot",
      headers,
      frame("viewer.snapshot", query),
    ),
    await ask(
      hub,
      "feed",
      "/feed/work/list",
      headers,
      frame("work.list", { limit: 100 }),
    ),
  ]) {
    const { rows, items } = payload as unknown as Record<
      "rows" | "items",
      Row[] | undefined
    >;
    const found = rows ?? items ?? [];
    expect(status).toBe(200);
    // The row of the damaged one stands too, as one that can't be read.
    expect(found.map(({ workId }) => workId)).toEqual(
      expect.arrayContaining([opened, handed]),
    );
    expect(found.filter(isMarked).map(({ workId }) => workId)).toEqual([
      opened,
    ]);
  }
  write(hub, "DELETE FROM control_request WHERE request_id='again'");
  for (const { status, rows } of await pages.told(1)) {
    expect([status, rows.filter(isMarked)]).toEqual([200, []]);
    expect(rows.length).toBeGreaterThan(0);
  }
}

for (const [name, body, disposition] of [
  ["that can't be read", "{ broken", "NULL"],
  ["that can't be read, and was ended,", "{ broken", "'superseded'"],
  ["at an impossible time, and was ended,", AT_NO_TIME, "'superseded'"],
] as const)
  test(
    `a request for one more round ${name} holds back no other pull request`,
    () => holdsBackNoOther(body, disposition),
    60_000,
  );

for (const repository of [WIDGETS, SECRETS])
  test(`a broken write that opened a pull request in ${repository.repoId} ends the updates and marks no healthy item`, async () => {
    using scratch = enrollmentScratch();
    const hub = await openPairs(scratch);
    await using _hub = hub;
    const pages = await openPages(hub, scratch);
    const { keeper, handed } = idsOf(WIDGETS);
    for (const column of ["evidence", "target_body"]) {
      const repair = breakRecord(hub, ["effect", column], repository);
      for (const id of [keeper, handed])
        await change(hub, id, scratch.clock.now(), `Changed beside ${column}`);
      for (const ms of LATER)
        for (const { status, code, rows } of await pages.told(ms))
          expect([column, status, code, rows]).toEqual([
            column,
            500,
            "internal-defect",
            [],
          ]);
      repair();
      for (const { status, rows } of await pages.told(1)) {
        expect([status, rows.filter(isMarked)]).toEqual([200, []]);
        expect(rows.length).toBeGreaterThan(0);
      }
    }
  }, 60_000);

test("the app's page stays live past a broken offer and a broken handover, also after a reload", async () => {
  using scratch = enrollmentScratch();
  const hub = await openPairs(scratch);
  await using _hub = hub;
  let kept: KeptView | undefined;
  const open = () => {
    const viewer = new LiveViewer(
      new ViewerProtocol(browser, (wire, headers, signal) => {
        for (const [name, value] of Object.entries(asAlice))
          headers.set(name, value);
        return fetch(`${hub.listeners.feed?.origin}${wire.path}`, {
          method: wire.method,
          headers,
          signal,
          ...(wire.body === undefined ? {} : { body: wire.body }),
        });
      }),
      undefined,
      {
        load: async () => kept,
        keep: (view) => {
          kept = view;
        },
        flush: async () => undefined,
        clear: async () => {
          kept = undefined;
        },
      },
    );
    viewer.setActive(true);
    return viewer;
  };
  const shows = (viewer: LiveViewer, title?: string) =>
    until(
      viewer,
      ({ phase, current, view }) =>
        phase === "live" &&
        current &&
        (!title ||
          [...(view?.rows.values() ?? [])].some((row) => row.title === title)),
      10_000,
    );
  const first = open();
  await shows(first);
  const before = kept;
  expect(before).toBeDefined();
  for (const record of [OFFER, HANDOVER]) breakRecord(hub, record);
  const { opener, handed } = idsOf(WIDGETS);
  let titles: string[] = [];
  for (const ms of LATER) {
    scratch.advance(ms);
    titles = [`Opener after ${ms}`, `Handed after ${ms}`];
    for (const [n, id] of [opener, handed].entries())
      await change(hub, id, scratch.clock.now(), titles[n] ?? "");
    for (const title of titles) await shows(first, title);
  }
  first.dispose();
  // A page that is loaded again goes on from the place that it kept.
  kept = before;
  const again = open();
  for (const title of titles) await shows(again, title);
  again.dispose();
}, 60_000);
