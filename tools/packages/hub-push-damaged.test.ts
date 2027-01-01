// Scope: which notices go to which devices while a stored record of one item or
// of two is damaged, and after it is whole again. Time goes on before every
// pass, as it does for a Hub.
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { HubStorageError } from "../../packages/hub/src/storage/connection.ts";
import { pushStorePath } from "../../packages/hub/src/push/store.ts";
import { enrollmentScratch, type Scratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import {
  asBob,
  BOB,
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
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

const pull = (n: number) => `pull:${FORGE}:${WIDGETS.repositoryId}:${n}`;
const issue = (n: number) => `issue:${FORGE}:${WIDGETS.repositoryId}:${n}`;
const OWN = `repo:["${FORGE}","${WIDGETS.repositoryId}"]`;
const json = (value: object) => `'${JSON.stringify(value)}'`;
/** Opened by an attempt on issue 21, handed over for issue 22, and on their own. */
const [OPENED, HANDED, ALONE, HEALTHY] = [31, 32, 35, 36] as const;
const MARK = "{ marked-content";
/** An issue that lives in another tracker, and the pull request made for it. */
const TRACKER = "tracker:linear.example";
const [TRACKED_ISSUE, TRACKED] = ["issue:linear.example:team:37", 37];
const names = { repo: WIDGETS.repoId, baseBranch: "main" };

/** The records with which an attempt on `workId` opened pull request `n`. */
function opened(workId: string, target: string[], n: number, at: number) {
  const host = "d".repeat(32);
  const branch = `jig/${n}`;
  const id = JSON.stringify([FORGE, WIDGETS.repositoryId, branch]);
  return [
    `INSERT INTO work_order VALUES ('work','${workId}',${json(target)},1,1,NULL,1,'{}')`,
    `INSERT INTO offer VALUES ('work','offer-${n}','${host}','boot','${workId}',1,1,'claimed',${at},${json({ targets: [{ kind: "branch", id }], inputs: [] })})`,
    `INSERT INTO attempt VALUES ('work','${workId}',1,'${host}','boot',1,'lease-${n}',${at},NULL,NULL,'completed',${at})`,
    `INSERT INTO attempt_recovery VALUES ('work','${workId}',1,'offer-${n}',1)`,
    `INSERT INTO effect VALUES ('work','open-${n}','${workId}',1,'${String(n).padStart(32, "0")}','forge.write',
      ${json({ action: "pr-open", branch, headBranch: branch, ...names })},'digest',1,'confirmed-applied',
      ${json({ appliedProof: { forgeRecordId: String(n) } })},${at})`,
  ];
}

interface Hurt {
  readonly pull: number;
  readonly hurt: string;
  readonly heal: string;
}
const within = (n: number, table: string, column: string, where: string) => ({
  pull: n,
  hurt: `UPDATE ${table} SET ${column}='${MARK}'||${column} WHERE ${where}`,
  heal: `UPDATE ${table} SET ${column}=substr(${column},${MARK.length + 1}) WHERE ${where}`,
});
const added = (n: number, family: string): Hurt => ({
  pull: n,
  hurt: `INSERT INTO event_record VALUES ('${OWN}','${family}','["pull",${n}]',9000,'b',${2 ** 41},'${MARK}')`,
  heal: `DELETE FROM event_record WHERE family='${family}' AND revision=9000`,
});
const ofItem = (n: number) => `p='${OWN}' AND item='["pull",${n}]'`;
const HURT = {
  "the offer that led to it": within(
    OPENED,
    "offer",
    "payload",
    `work_id='${issue(21)}'`,
  ),
  "the offer that led to it from another tracker": within(
    TRACKED,
    "offer",
    "payload",
    `work_id='${TRACKED_ISSUE}'`,
  ),
  "its handover": within(
    HANDED,
    "event_record",
    "body",
    `family='pull-takeover' AND p='${OWN}'`,
  ),
  "its own facts": within(ALONE, "source_item", "presence", ofItem(ALONE)),
  "its revision": {
    pull: ALONE,
    hurt: `UPDATE source_item SET evidence_rev=-evidence_rev WHERE ${ofItem(ALONE)}`,
    heal: `UPDATE source_item SET evidence_rev=-evidence_rev WHERE ${ofItem(ALONE)}`,
  },
  "the time of its change": within(
    ALONE,
    "event_record",
    "body",
    `family='trusted-confirmation' AND entity='["pull",${ALONE}]'`,
  ),
  "its last read": added(ALONE, "pull-readiness"),
  "a read without an answer": added(ALONE, "readiness-attempt"),
  "its end": added(OPENED, "pull-settlement"),
  "a request for one more round": {
    pull: OPENED,
    hurt: `INSERT INTO control_request VALUES ('work','again','${pull(OPENED)}','retry','person',1,'${MARK}',NULL)`,
    heal: "DELETE FROM control_request WHERE request_id='again'",
  },
  "its merge wish": {
    pull: ALONE,
    hurt: `INSERT INTO merge_wish VALUES ('work','${pull(ALONE)}','wish','{}')`,
    heal: "DELETE FROM merge_wish WHERE request_id='wish'",
  },
} satisfies Record<string, Hurt>;

/** Alice may see these pull requests on two devices, and Bob may not. */
async function world(scratch: Scratch, status = () => 201) {
  const device = makeDevice();
  const sent: string[] = [];
  const told: string[] = [];
  let beforeSend: (() => void) | undefined;
  const hub = await openWork(scratch, {
    onUnreadableWork: (found) => {
      expect(JSON.stringify(found)).not.toContain("marked");
      told.push(found.workId);
    },
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: () => {
        beforeSend?.();
        beforeSend = undefined;
        return PUBLIC_DNS();
      },
      coalesceMs: 600_000,
      sendRaw: async ({ pinned, body }) => {
        const { path, readyCount } = decryptPush(body, device);
        const shown = decodeURIComponent(path).split(":").at(-1);
        const code = status();
        if (code === 201)
          sent.push(`${pinned.url.pathname} ${shown} of ${readyCount}`);
        return { status: code, retryAfterHeader: code === 429 ? "60" : null };
      },
    },
  });
  await hub.admin.allowViewer(terms);
  await hub.admin.allowViewer({
    ...terms,
    viewer: BOB,
    repositories: [SECRETS.repoId],
  });
  const write = (text: string) => storeWork(hub, (db) => void db.run(text));
  const at = scratch.clock.now() - MINUTE;
  for (const n of [21, 22]) await keepIssue(hub, issue(n), at);
  for (const text of [
    ...opened(issue(21), [OWN, '["issue",21]'], OPENED, at),
    ...opened(TRACKED_ISSUE, [TRACKER, '["team","37"]'], TRACKED, at),
    `INSERT INTO source_item(p,item,source_kind,source_state,repo,issue_key,family_revision,evidence_rev,title,presence)
      VALUES ('${TRACKER}','["team","37"]','issue','open','${WIDGETS.repositoryId}','T-37','{}',1,'T','{}')`,
    `INSERT INTO event_record VALUES ('${OWN}','pull-takeover','["pull",${HANDED}]',1,'${issue(22)}',${at},
      ${json({ version: 1, branch: "person/32", issue: issue(22), actor: "person", ...names })})`,
  ])
    write(text);
  const people = [
    ["/alice/1", await browser(hub, asAlice)],
    ["/alice/2", await browser(hub, asAlice)],
    ["/bob", await browser(hub, asBob)],
  ] as const;
  return {
    hub,
    write,
    told,
    /** Do this once, when the next notice is about to be sent. */
    beforeSend(act: () => void) {
      beforeSend = act;
    },
    async subscribe() {
      for (const [device_, headers] of people) {
        const endpoint = `https://fcm.googleapis.com${device_}`;
        const { status: answer } = await ask(
          hub,
          "feed",
          "/feed/push/subscribe",
          headers,
          frame("push.subscribe", {
            endpoint,
            keys: device.keys,
            eventKinds: ["pr-ready"],
          }),
        );
        expect(answer).toBe(200);
      }
    },
    ready(n: number, head = "c") {
      scratch.advance(1_000);
      return keepReadyPull(hub, scratch.clock.now(), {
        prNumber: n,
        headSha: head.repeat(40),
      });
    },
    /** What one more pass sends, some seconds later. */
    async pass() {
      scratch.advance(11_000);
      await pushOf(hub).flush();
      return sent.splice(0).sort();
    },
    isAtEnd: () =>
      pushOf(hub).store.lastSerial() ===
      hub.hub.feedPosition(scratch.clock.now()).serial,
  };
}

const toAlice = (what: string) => [`/alice/1 ${what}`, `/alice/2 ${what}`];

type Name = keyof typeof HURT;
const SETS: readonly (readonly Name[])[] = [
  ...(Object.keys(HURT) as Name[]).map((name) => [name]),
  ["its handover", "its own facts"],
  ["a request for one more round", "its handover"],
  ["its merge wish", "its end"],
];

for (const names of SETS)
  for (const isFirstDevice of [false, true])
    test(`a notice goes out past a damaged record: ${names.join(", and ")}${isFirstDevice ? ", before the first device came" : ""}`, async () => {
      using scratch = enrollmentScratch();
      const w = await world(scratch);
      await using _hub = w.hub;
      const hurt = names.map((name): Hurt => HURT[name]);
      const pulls = hurt.map((one) => one.pull);
      if (!isFirstDevice) {
        await w.subscribe();
        expect(await w.pass()).toEqual([]);
      }
      for (const n of pulls) await w.ready(n);
      for (const n of [21, 22])
        await keepIssue(w.hub, issue(n), scratch.clock.now());
      if (isFirstDevice) expect(await w.pass()).toEqual([]);
      for (const one of hurt) w.write(one.hurt);
      if (isFirstDevice) await w.subscribe();
      // Jig works on the one that was handed over too, as on a damaged one.
      const healthy = [HEALTHY, HANDED].filter((n) => !pulls.includes(n));
      for (const n of healthy) await w.ready(n);
      const shown = (ns: number[], count: number) =>
        toAlice(`${ns.length > 1 ? "/#merge" : ns[0]} of ${count}`);
      // What the offer led to can be read from the change alone.
      const isKnown = names[0] === "the offer that led to it" && !isFirstDevice;
      const first = isKnown ? [...pulls, ...healthy] : healthy;
      expect(await w.pass()).toEqual(shown(first, first.length));
      expect(w.isAtEnd()).toBe(true);
      const named = [...new Set(w.told)];
      if (!isKnown)
        expect(named).toEqual(expect.arrayContaining(pulls.map(pull)));
      for (const id of named)
        expect([
          ...pulls.map(pull),
          issue(21),
          issue(22),
          TRACKED_ISSUE,
        ]).toContain(id);
      expect(w.told).toHaveLength(named.length);
      expect(await w.pass()).toEqual([]);
      for (const one of hurt) w.write(one.heal);
      expect(await w.pass()).toEqual([]);
      for (const n of pulls) await w.ready(n, isFirstDevice ? "e" : "c");
      expect(await w.pass()).toEqual(
        isKnown ? [] : shown(pulls, pulls.length + healthy.length),
      );
      expect(await w.pass()).toEqual([]);
      expect(w.told).toHaveLength(named.length);
    }, 30_000);

for (const [name, hurt, heal] of [
  [
    "the write that opened a pull request, which all share, is damaged",
    `UPDATE effect SET evidence='${MARK}'||evidence WHERE reservation='open-${OPENED}'`,
    `UPDATE effect SET evidence=substr(evidence,${MARK.length + 1}) WHERE reservation='open-${OPENED}'`,
  ],
  [
    "a table is gone",
    "ALTER TABLE attempt RENAME TO attempt_away",
    "ALTER TABLE attempt_away RENAME TO attempt",
  ],
] as const)
  for (const isBesideDamage of [false, true])
    test(`no notice is lost and nothing is marked while ${name}${isBesideDamage ? ", beside a damaged item" : ""}`, async () => {
      using scratch = enrollmentScratch();
      const w = await world(scratch);
      await using _hub = w.hub;
      await w.subscribe();
      await w.pass();
      await w.ready(OPENED);
      await w.ready(ALONE);
      await w.ready(HANDED);
      const own = HURT["its own facts"];
      if (isBesideDamage) w.write(own.hurt);
      w.write(hurt);
      for (const _ of [1, 2]) {
        expect(await w.pass()).toEqual([]);
        expect(w.isAtEnd()).toBe(false);
      }
      expect(w.told).toEqual([]);
      w.write(heal);
      expect(await w.pass()).toEqual(
        toAlice(`/#merge of ${isBesideDamage ? 2 : 3}`),
      );
      expect(w.told).toEqual(isBesideDamage ? [pull(ALONE)] : []);
      expect(await w.pass()).toEqual([]);
    }, 30_000);

for (const name of ["its own facts", "its revision"] as const)
  test(`a notice that waits for a second try stays while ${name} can't be read, and holds up no other`, async () => {
    using scratch = enrollmentScratch();
    let status = 429;
    const w = await world(scratch, () => status);
    await using _hub = w.hub;
    await w.subscribe();
    await w.ready(ALONE);
    expect(await w.pass()).toEqual([]);
    status = 201;
    w.write(HURT[name].hurt);
    scratch.advance(MINUTE);
    await w.ready(HEALTHY);
    expect(await w.pass()).toEqual(toAlice(`${HEALTHY} of 1`));
    expect(await w.pass()).toEqual([]);
    expect(w.told).toEqual([pull(ALONE)]);
    w.write(HURT[name].heal);
    expect(await w.pass()).toEqual(toAlice(`${ALONE} of 2`));
    await w.ready(ALONE);
    expect(await w.pass()).toEqual([]);
  }, 30_000);

test("a read past damage knows too that no host looks whether an older conflict is real", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  scratch.advance(1_000);
  await keepPull(w.hub, scratch.clock.now(), undefined, {
    facts: { prNumber: HANDED, unresolvedThreadCount: 0, pullLabels: [] },
    readiness: {
      headBranch: {
        name: `person/${HANDED}`,
        repositoryId: WIDGETS.repositoryId,
      },
      points: [],
      policy: {
        revision: null,
        requiredChecks: [],
        reviewerApp: null,
        reviewerPattern: null,
        reviewWitness: null,
        holdLabels: [],
      },
      checks: [],
      mergeable: "UNKNOWN",
      earlierComparison: {
        mergeable: "CONFLICTING",
        baseRefOid: "e".repeat(40),
      },
      mergeState: "CLEAN",
      threadsComplete: true,
      reviewedHead: false,
      earlierLine: {},
    },
  });
  const { hub } = w.hub;
  const [id, ids] = [pull(HANDED), [WIDGETS.repositoryId]];
  const strict = hub.workItem(id, ids)?.repair;
  expect(strict?.decision).toEqual({ kind: "wait", reason: "evidence" });
  const damaged = {
    ...hub,
    workItem: () => {
      throw new HubStorageError("invalid-database", "a damaged record");
    },
  };
  using past = hub.noticeReads(scratch.clock.now());
  expect(
    past.read(id, damaged, ({ workItem }) => workItem(id, ids)?.repair),
  ).toEqual(strict);
}, 30_000);

test("a damaged item is not read again while nothing changes", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.subscribe();
  await w.pass();
  await w.ready(ALONE);
  w.write(HURT["its own facts"].hurt);
  await w.pass();
  let read = 0;
  const { noticeReads } = w.hub.hub;
  w.hub.hub.noticeReads = (atMs) => {
    const reads = noticeReads(atMs);
    return {
      read: (...asked) => {
        read += 1;
        return reads.read(...asked);
      },
      [Symbol.dispose]: () => reads[Symbol.dispose](),
    };
  };
  for (const _ of [1, 2, 3]) await w.pass();
  expect(read).toBe(0);
  await w.ready(HEALTHY);
  await w.pass();
  expect(read).toBeGreaterThan(0);
}, 30_000);

test("a change of a damaged item is refused, and its notice comes once it is stored", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.subscribe();
  await w.ready(OPENED);
  expect(await w.pass()).toEqual(toAlice(`${OPENED} of 1`));
  const own = HURT["the offer that led to it"];
  w.write(own.hurt);
  await expect(w.ready(OPENED, "e")).rejects.toThrow();
  await w.ready(HEALTHY);
  expect(await w.pass()).toEqual(toAlice(`${HEALTHY} of 2`));
  w.write(own.heal);
  await w.ready(OPENED, "e");
  expect(await w.pass()).toEqual(toAlice(`${OPENED} of 2`));
  expect(await w.pass()).toEqual([]);
}, 30_000);

test("a record that is damaged just before its notice is sent keeps the notice, and holds up no other", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.subscribe();
  await w.ready(ALONE);
  const own = HURT["its own facts"];
  w.beforeSend(() => w.write(own.hurt));
  await w.pass();
  await w.ready(HEALTHY);
  const others = await w.pass();
  expect(others).toEqual(toAlice(`${HEALTHY} of 1`));
  w.write(own.heal);
  scratch.advance(MINUTE);
  expect(await w.pass()).toEqual(toAlice(`${ALONE} of 2`));
  expect(await w.pass()).toEqual([]);
}, 30_000);

test("a Hub that lost its record of notices starts beside a damaged item", async () => {
  using scratch = enrollmentScratch();
  const w = await world(scratch);
  await using _hub = w.hub;
  await w.ready(ALONE);
  await w.ready(HEALTHY);
  const own = HURT["its own facts"];
  w.write(own.hurt);
  const path = pushStorePath(w.hub.config.databasePath);
  await w.hub.restart(0, undefined, () => {
    for (const end of ["", "-wal", "-shm"])
      rmSync(`${path}${end}`, { force: true });
  });
  expect(await w.pass()).toEqual([]);
  expect(w.told).toEqual([pull(ALONE)]);
  await w.subscribe();
  expect(await w.pass()).toEqual([]);
  await w.ready(HANDED);
  expect(await w.pass()).toEqual(toAlice(`${HANDED} of 2`));
  await w.hub.restart(0, undefined, () => w.write(own.heal));
  await w.ready(ALONE);
  expect(await w.pass()).toEqual(toAlice(`${ALONE} of 3`));
  expect(await w.pass()).toEqual([]);
}, 30_000);
