// Scope: the teams of a whole Hub, for people who all read both repositories:
// somebody sees the machines of their team and no others, on every operation
// the Hub mounts and in every way to ask. Each operation has a row in SHOWS, so
// a new one fails here until it has one, and one that shows a machine to
// anybody else fails whatever its row says. Then what ends or changes it: the
// group, the session, the team, and what a token was cut to.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { HostCapacityReply } from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { nameOf, signedIn } from "./hub-oidc-fixture.ts";
import {
  ADMINS,
  DAMAGE,
  everyWay,
  LABELS,
  NAMED,
  NORTH,
  openTeams,
  RIGHTS,
  type Side,
  SIDES,
  SOUTH,
  teamGroup,
  WAITING,
} from "./hub-teams-fixture.ts";
import { ABSENT, questionsAbout } from "./hub-viewer-questions.ts";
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
  decryptPush,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  PULL,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

/** What an operation shows of a machine that the person sees. */
type Shows =
  | "nothing"
  /** Its ID, or its ID and its name. */
  | "id"
  | "id and name"
  /** Its ID, only to somebody who sees every machine there is. */
  | "id to the whole fleet"
  /** The IDs of their own teams' machines, and of all teams' only to somebody
   * who sets up teams. */
  | "id by team"
  | "id to who sets up teams"
  /** Its ID, and to everybody who reads the work the name of the shared
   * machine it ran on. */
  | "id, and the name to every reader";
const SHOWS: Readonly<Record<string, Shows>> = {
  "viewer.hello": "nothing",
  "health.check": "nothing",
  "health.use": "id to the whole fleet",
  "health.stall": "nothing",
  "health.caching": "nothing",
  "health.totals": "nothing",
  "health.deliveries": "nothing",
  "priorities.status": "nothing",
  // rolling-upgrade/status-page.test.ts has a Hub with a rollout.
  "rollout.status": "nothing",
  "host.capacity": "id and name",
  "push.config": "nothing",
  "api.describe": "nothing",
  "hub.version": "nothing",
  // Nobody here may export. hub-export.test.ts has who may.
  "export.start": "nothing",
  "export.page": "nothing",
  "viewer.token.list": "nothing",
  "viewer.token.issue": "nothing",
  "viewer.token.refresh": "nothing",
  "viewer.token.revoke": "nothing",
  "viewer.snapshot": "id and name",
  "viewer.changes": "id",
  "working-set": "nothing",
  "work.list": "id",
  "work.show": "id, and the name to every reader",
  "work.diff": "nothing",
  "work.rounds": "nothing",
  "work.publication.show": "nothing",
  "work.publication.decide": "nothing",
  "work.answer": "nothing",
  "work.dispatch": "nothing",
  "work.hold": "nothing",
  "work.retry": "nothing",
  "work.release": "nothing",
  "work.stop": "nothing",
  "merge.show": "nothing",
  "merge.wish": "nothing",
  "merge.withdraw": "nothing",
  "inbox.list": "nothing",
  "inbox.post": "nothing",
  "write.check": "nothing",
  "write.settle": "nothing",
  "request.show": "nothing",
  "receipt.get": "nothing",
  "thread.get": "nothing",
  "teams.list": "id by team",
  "teams.create": "nothing",
  "teams.replace": "nothing",
  "teams.remove": "nothing",
  "teams.history": "id to who sets up teams",
  "topic.own": "nothing",
  // Nobody here has a topic. hub-topic-page.test.ts has who opens one.
  "topic.list": "nothing",
  "topic.page": "nothing",
  "topic.question": "nothing",
  "topic.archive": "nothing",
  // Nobody here has a token for an agent. hub-topic-access.test.ts has those.
  "topic.read": "nothing",
  "topic.wait": "nothing",
  "topic.write": "nothing",
  "decision.ask": "nothing",
  "task.write": "nothing",
  // Nobody asked them anything. hub-decision-answers.test.ts has who was asked.
  "decision.list": "nothing",
  "decision.answer": "nothing",
  "decision.tell": "nothing",
  "decision.later": "nothing",
  // Nor handed them a task. hub-tasks.test.ts has who was.
  "task.list": "nothing",
  "task.done": "nothing",
  "task.tell": "nothing",
};
/** What this Hub answers nobody, so its row above says nothing yet. */
const UNANSWERED = [
  "decision.answer",
  "decision.ask",
  "decision.later",
  "decision.tell",
  "export.page",
  "export.start",
  "health.check",
  "health.stall",
  "merge.wish",
  "merge.withdraw",
  "priorities.status",
  "receipt.get",
  "request.show",
  "rollout.status",
  "task.done",
  "task.tell",
  "task.write",
  "teams.remove",
  "teams.replace",
  "thread.get",
  "topic.archive",
  "topic.page",
  "topic.question",
  "topic.read",
  "topic.wait",
  "topic.write",
  "viewer.token.refresh",
  "viewer.token.revoke",
  "work.answer",
  "work.dispatch",
  "work.publication.decide",
  "work.publication.show",
  "work.release",
  "work.retry",
  "write.check",
  "write.settle",
];
/** What a browser says of its own device, and asks about nothing. */
const OWN_DEVICE = ["push.subscribe", "push.unsubscribe"];

const SETS_UP = "those who set up teams";
/** Whether somebody of this kind sees every machine there is. */
const seesFleet = (who: string) =>
  who === "the administrators" || who === SETS_UP;

function expectedOf(route: string, sees: readonly Side[], who: string) {
  const isFleet = seesFleet(who);
  const shows = SHOWS[route];
  assert(shows, `${route} has no row in SHOWS`);
  const ids = sees.map((side) => `id of ${side}`);
  const names = (sides: readonly Side[]) =>
    sides.map((side) => `name of ${side}`);
  switch (shows) {
    case "nothing":
      return [];
    case "id":
      return ids;
    case "id and name":
      return [...ids, ...names(sees)];
    case "id to the whole fleet":
      return isFleet ? ids : [];
    case "id by team":
      return isFleet && who !== SETS_UP ? [] : ids;
    case "id to who sets up teams":
      return who === SETS_UP ? ids : [];
    case "id, and the name to every reader":
      return [...ids, ...names(SIDES)];
  }
}

test.each<[string, readonly string[] | undefined, readonly Side[]]>([
  ["one team", ["north-people"], ["north"]],
  ["the other team", ["south-people"], ["south"]],
  ["both teams", ["north-people", "south-people"], SIDES],
  ["a group in no team", ["guests"], []],
  ["the administrators", ["admins"], SIDES],
  ["nobody's group, but the trusted front", undefined, []],
  [SETS_UP, undefined, SIDES],
])(
  "on every operation, somebody of %s sees the machines of their teams and no others",
  async (who, groups, sees) => {
    using scratch = enrollmentScratch();
    await using scene = await openTeams(scratch);
    const { hub, ids } = scene;
    for (const side of SIDES) await scene.propose(side);
    const rights = [...RIGHTS, "teams.configure"] as const;
    if (who === SETS_UP)
      await hub.admin.allowViewer({
        ...terms,
        repositories: [WIDGETS.repoId, SECRETS.repoId],
        capabilities: rights,
        fleetScope: "all",
      });
    const person = await everyWay(
      hub,
      "somebody",
      groups,
      who === SETS_UP ? rights : RIGHTS,
    );
    const cursors = await person.cursors();
    // The changes tell of what happened after the person last read.
    for (const side of SIDES) await scene.run(side);

    const told = new Map<string, Set<string>>();
    const answered = new Set<string>();
    const asked = person.routes.filter(
      ({ route }) => !OWN_DEVICE.includes(route.name),
    );
    for (const [side, { repoId }] of [
      ["north", WIDGETS],
      ["south", SECRETS],
    ] as const) {
      const names = {
        ...ABSENT,
        issue: WAITING[side],
        pull: PULL,
        repository: repoId,
      };
      for (const { at, payload } of questionsAbout(names, cursors, asked)) {
        const { status, body } = await person.send(at, payload);
        const { name } = at.route;
        if (status === 200) answered.add(name);
        const facts = told.get(name) ?? new Set();
        told.set(name, facts);
        SIDES.forEach((each) => {
          if (body.includes(ids[each])) facts.add(`id of ${each}`);
          if (body.includes(LABELS[each])) facts.add(`name of ${each}`);
        });
      }
    }
    expect(
      Object.fromEntries(
        [...told].map(([route, facts]) => [route, [...facts].toSorted()]),
      ),
    ).toEqual(
      Object.fromEntries(
        [...told.keys()].map((route) => [
          route,
          expectedOf(route, sees, who).toSorted(),
        ]),
      ),
    );
    // Only whoever sets up teams is answered on the calls that do it.
    if (seesFleet(who))
      expect(
        [...told.keys()].filter((route) => !answered.has(route)).toSorted(),
      ).toEqual(
        who === SETS_UP
          ? UNANSWERED
          : [...UNANSWERED, "teams.create", "teams.history"].toSorted(),
      );
  },
  30_000,
);

type Reader = Awaited<ReturnType<typeof signedIn>>;
const hostsOf = async (person: Pick<Reader, "read">) => {
  const { status, payload } = await person.read(
    "/feed/fleet/hosts",
    "host.capacity",
  );
  expect(status).toBe(200);
  const { items, page } = payload as unknown as HostCapacityReply["payload"];
  // Nor is a machine that is not listed counted.
  expect(page.totalEstimate).toBe(items.length);
  return items;
};
const idsOf = async (person: Pick<Reader, "read">) =>
  (await hostsOf(person)).map(({ hostId }) => hostId);
/** Note by name each of these people who is told that their access changed. */
function subscribed(hub: TestHub, subs: readonly string[], woken: string[]) {
  const ends = subs.map((sub) =>
    hub.viewers.directory.subscribe(nameOf(sub), "", () => woken.push(sub)),
  );
  return {
    [Symbol.dispose]() {
      for (const end of ends) end();
    },
  };
}
const revisionOf = (hub: TestHub, sub: string) =>
  hub.hub.findViewer(nameOf(sub))?.grantRevision ?? 0;

test("somebody of a team reads no account in why a launch was refused, whatever the Hub keeps of it", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  await scene.run("north");
  const workId = `issue:${FORGE}:${SECRETS.repositoryId}:41`;
  const now = scratch.clock.now();
  // Each record a refused launch leaves, planted as it is stored: a version of
  // the Hub that does not know a family shows nothing of it either.
  const texts = {
    "launch-payer":
      "Account payer-of-north may not pay for work here until the administrator allows it in Jig's setting payer",
    "launch-stand-in":
      "Account payer-of-north only stands in, and Jig can't rule out that account owner-of-north can start this work",
  };
  storeWork(hub, (db) => {
    db.run(
      "UPDATE attempt SET terminal='released:runner-budget-exhausted' WHERE work_id=?",
      [workId],
    );
    for (const [family, reason] of Object.entries(texts))
      db.run(
        `INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
         VALUES('work',?,?,1,?,?,?)`,
        [
          family,
          workId,
          ids.north,
          now,
          JSON.stringify({ reason, retryMs: 300_000, runner: "claude" }),
        ],
      );
  });
  const names = {
    ...ABSENT,
    issue: workId,
    pull: PULL,
    repository: SECRETS.repoId,
  };
  for (const group of [NORTH.group, SOUTH.group, "guests"]) {
    const person = await everyWay(hub, group, [group]);
    const told = new Set<string>();
    let shown = 0;
    const asked = person.routes.filter(
      ({ route }) => !OWN_DEVICE.includes(route.name),
    );
    for (const { at, payload } of questionsAbout(
      names,
      await person.cursors(),
      asked,
    )) {
      const { status, body } = await person.send(at, payload);
      if (status === 200 && at.route.name === "work.show") shown += 1;
      if (/(?:payer|owner)-of-north/.test(body)) told.add(at.route.name);
    }
    expect({ group, told: [...told] }).toEqual({ group, told: [] });
    expect(shown).toBeGreaterThan(0);
  }
}, 30_000);

test("the machine of one team says nothing of its work for the other team's repository", async () => {
  using scratch = enrollmentScratch();
  // Each machine works for both repositories.
  await using scene = await openTeams(scratch, {
    grants: [
      { ...NORTH, repositories: [WIDGETS.repoId] },
      { ...SOUTH, repositories: [SECRETS.repoId] },
      ADMINS,
    ],
  });
  const { hub, ids } = scene;
  for (const side of SIDES) {
    await scene.propose(side);
    await scene.run(side);
  }
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  const bob = await signedIn(hub, "bob", [SOUTH.group]);
  const both = await signedIn(hub, "both", [NORTH.group, SOUTH.group]);
  const [north] = await hostsOf(alice);
  const [south] = await hostsOf(bob);
  assert(north && south);
  // Each machine has two attempts, one for each repository.
  const ada = await signedIn(hub, "ada", ["admins"]);
  for (const row of await hostsOf(ada))
    expect(row).toMatchObject({ activeAttemptCount: 2 });
  expect([north, south]).toMatchObject([
    { hostId: ids.north, activeAttemptCount: 1 },
    { hostId: ids.south, activeAttemptCount: 1 },
  ]);
  // Being in both teams adds the machines and nothing about either.
  const byId = (a: { hostId: string }, b: { hostId: string }) =>
    a.hostId < b.hostId ? -1 : 1;
  expect((await hostsOf(both)).toSorted(byId)).toEqual(
    [north, south].toSorted(byId),
  );
  // A machine that both teams share shows the work of both.
  await scene.setTeam("south", [SOUTH.group], ["north", "south"]);
  const shared = (await hostsOf(both)).find((one) => one.hostId === ids.north);
  expect(shared).toMatchObject({ activeAttemptCount: 2 });
});

test("a machine with a full disk names a held result only by the groups that show this machine", async () => {
  using scratch = enrollmentScratch();
  const fleet = {
    ...teamGroup("fleet-of-widgets", { fleetScope: "all" }),
    repositories: [WIDGETS.repoId],
  };
  const watchers = {
    ...fleet,
    group: "watchers",
    capabilities: ["health.read"] as const,
  };
  const readers = {
    ...fleet,
    group: "readers",
    capabilities: ["work.read"] as const,
    fleetScope: "none" as const,
  };
  await using scene = await openTeams(scratch, {
    grants: [
      fleet,
      watchers,
      readers,
      { ...SOUTH, repositories: [SECRETS.repoId] },
    ],
  });
  const { hub, ids, machines } = scene;
  // The northern machine holds a result of each repository.
  await scene.propose("north");
  await scene.run("north");
  const widgets = WAITING.north;
  const secrets = `issue:${FORGE}:${SECRETS.repositoryId}:41`;
  const { hostId, boot } = machines.north;
  const now = scratch.clock.now();
  expect(
    await hub.hub.recordHostStatus(
      { hostId, boot, grantRevision: 1, nowMs: now },
      {
        kind: "host.status",
        v: 1,
        id: "full-disk",
        payload: {
          hostSampleSeq: 1,
          sampledAtMs: now,
          totalSlots: 2,
          availableSlots: 0,
          activeAttempts: 2,
          degraded: true,
          limitedBy: "disk",
          unplacedWork: [widgets, secrets].map((workId) => ({
            workId,
            reason: "The disk refuses to keep its result (ENOSPC)",
          })),
        },
      },
    ),
  ).toMatchObject({ ok: true });

  /** What the list of machines names on the northern machine, and Health too. */
  async function named(sub: string, ...groups: string[]) {
    const person = await signedIn(hub, sub, groups);
    const namesIn = (rows: HostCapacityReply["payload"]["items"]) =>
      rows
        .find((row) => row.hostId === ids.north)
        ?.circuitBreakerStates.map(({ dependency }) => dependency)
        .toSorted();
    const listed = namesIn(await hostsOf(person));
    const { status, payload } = await person.read(
      "/feed/snapshot",
      "viewer.snapshot",
      { views: ["health"] },
    );
    // Only somebody who reads some work gets a snapshot.
    const isReader = groups.some((group) => group !== watchers.group);
    expect(status).toBe(isReader ? 200 : 403);
    if (isReader) {
      const { health } = payload as unknown as {
        health: { hosts: HostCapacityReply["payload"]["items"] };
      };
      expect({ names: namesIn(health.hosts) }).toEqual({ names: listed });
    }
    return listed;
  }
  expect(await named("ada", fleet.group)).toEqual([`disk:${widgets}`]);
  expect(await named("wes", watchers.group)).toEqual([]);
  expect(await named("rea", watchers.group, readers.group)).toEqual([
    `disk:${widgets}`,
  ]);
  // The southern team reads the other work, and shows only its own machine.
  expect(await named("sue", SOUTH.group)).toBeUndefined();
  expect(await named("amy", fleet.group, SOUTH.group)).toEqual([
    `disk:${widgets}`,
  ]);
  expect(await named("wim", watchers.group, SOUTH.group)).toEqual([]);
  // Once the team has this machine too, both results are its people's to see.
  await scene.setTeam("south", [SOUTH.group], ["north", "south"]);
  expect(await named("sue", SOUTH.group)).toEqual([]);
  expect(await named("amy", fleet.group, SOUTH.group)).toEqual([
    `disk:${widgets}`,
    `disk:${secrets}`,
  ]);
});

test("somebody taken out of the group sees no machine from their next sign-in, and at the end of an old session", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  const before = await signedIn(hub, "alice", [NORTH.group]);
  expect(await idsOf(before)).toEqual([ids.north]);
  scratch.advance(HOUR);
  // Now the provider names another group, and then none that the Hub knows.
  const after = await signedIn(hub, "alice", ["guests"]);
  expect(await idsOf(after)).toEqual([]);
  expect((await hub.signIn({ sub: "alice", groups: ["cooks"] })).ok).toBe(
    false,
  );
  // An old session keeps what was verified for it, and ends in its time.
  expect(await idsOf(before)).toEqual([ids.north]);
  scratch.advance(before.expiresAtMs - scratch.clock.now());
  expect(await before.read("/feed/fleet/hosts", "host.capacity")).toEqual(
    refused(401, "unauthorized"),
  );
  expect(await idsOf(after)).toEqual([]);
  // Revoking the person ends every session at once.
  await hub.admin.revokeViewer({ viewer: nameOf("alice"), actor: "operator" });
  expect((await after.me()).status).toBe(401);
});

test("a token made from a session has its team, as far as it was cut, until that session ends", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  await scene.propose("north");
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  async function token(capabilities: readonly string[]) {
    const { status, payload } = await alice.read(
      "/feed/tokens/issue",
      "viewer.token.issue",
      issue(`token-${capabilities.length}`, { capabilities }).payload,
    );
    expect(status).toBe(200);
    const headers = bearer(payload.token);
    return {
      read: (path: string, kind: string, payload_: object = {}) =>
        ask(hub, "feed", path, headers, frame(kind, payload_)),
    };
  }
  const whole = await token(RIGHTS);
  const reads = await token(["work.read"]);
  expect(await idsOf(whole)).toEqual([ids.north]);
  expect(await reads.read("/feed/fleet/hosts", "host.capacity")).toEqual(
    refused(403, "outside-scope"),
  );
  const list = await reads.read("/feed/work/list", "work.list");
  expect(list.status).toBe(200);
  expect(JSON.stringify(list.payload)).not.toContain(ids.north);
  // A change of the team reaches the token too.
  await scene.setTeam("north", [NORTH.group], ["south"]);
  expect(await idsOf(whole)).toEqual([ids.south]);
  expect((await alice.leave()).status).toBe(200);
  expect(
    (await whole.read("/feed/fleet/hosts", "host.capacity")).status,
  ).not.toBe(200);
});

test("a team that loses a machine resets a held read before the command answers", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  await scene.propose("north");
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  const bob = await signedIn(hub, "bob", [SOUTH.group]);
  const cursorOf = async (person: Reader) => {
    const { payload } = await person.read("/feed/snapshot", "viewer.snapshot", {
      views: ["work"],
    });
    return (payload as unknown as { cursor: string }).cursor;
  };
  const cursor = await cursorOf(alice);
  const changes = (person: Reader, from: string, waitMs?: number) =>
    person.read("/feed/changes", "viewer.changes", {
      cursor: from,
      ...(waitMs ? { waitMs } : {}),
    });
  const held = changes(alice, cursor, 30_000);
  const others = await cursorOf(bob);
  const [aliceBefore, bobBefore] = ["alice", "bob"].map((sub) =>
    revisionOf(hub, sub),
  );
  await scene.setTeam("north", [NORTH.group], []);
  expect(revisionOf(hub, "alice")).toBe((aliceBefore ?? 0) + 1);
  // Every partition has the new revision, so none admits work under the old.
  expect(hub.hub.unconfirmedDirectoryGrants()).toEqual([]);
  const reset = {
    status: 200,
    payload: {
      reset: true,
      scopeInvalidation: { reason: "grant-narrowed" },
    },
  };
  expect(await held).toMatchObject(reset);
  expect(await changes(alice, cursor)).toMatchObject(reset);
  expect(await idsOf(alice)).toEqual([]);
  // Whoever lost nothing reads on.
  expect(revisionOf(hub, "bob")).toBe(bobBefore ?? 0);
  expect((await changes(bob, others)).payload).not.toHaveProperty("reset");
  // A machine that is added shows at the next read, without a new revision.
  await scene.setTeam("north", [NORTH.group], ["north", "south"]);
  expect(revisionOf(hub, "alice")).toBe((aliceBefore ?? 0) + 1);
  expect((await idsOf(alice)).toSorted()).toEqual(
    [ids.north, ids.south].toSorted(),
  );
  await hub.admin.removeTeam({ teamId: "north", actor: "operator" });
  expect(await idsOf(alice)).toEqual([]);
});

test("a team outlives a restart, and shows no machine that was revoked", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  await scene.setTeam("north", [NORTH.group], ["north", "south"]);
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  await hub.restart();
  expect((await idsOf(alice)).toSorted()).toEqual(
    [ids.north, ids.south].toSorted(),
  );
  await hub.admin.revokeHost({ hostId: ids.south, actor: "operator" });
  expect(await idsOf(alice)).toEqual([ids.north]);
  expect(hub.admin.signIn().teams).toEqual([
    { team: "north", withoutGrant: [], gone: [ids.south] },
    { team: "south", withoutGrant: [], gone: [ids.south] },
  ]);
  // The settings take the machines from the group, and the team stays.
  const { settings } = scene;
  settings.groupGrants = [{ ...NORTH, fleetScope: "none" }];
  await hub.restart();
  expect(await idsOf(alice)).toEqual([]);
  expect(hub.admin.teams()).toHaveLength(2);
});

test("a machine that turns personal leaves the team's view", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  await scene.propose("north");
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  expect(await idsOf(alice)).toEqual([ids.north]);
  storeWork(hub, (db) =>
    db.run(
      `UPDATE event_record SET body=json_set(body,'$.hostKind','personal')
       WHERE family='enrollment' AND entity='${ids.north}'`,
    ),
  );
  expect(await idsOf(alice)).toEqual([]);
  const { status, payload } = await alice.read(
    "/feed/snapshot",
    "viewer.snapshot",
    { views: ["work", "inbox", "health"] },
  );
  expect(status).toBe(200);
  for (const told of [ids.north, LABELS.north])
    expect(JSON.stringify(payload)).not.toContain(told);
});

test("a damaged team shows its machines to nobody, and stops nobody else", async () => {
  using scratch = enrollmentScratch();
  // The last two are parts of the name of north's own group.
  const others = ["guests", "people", "north"];
  await using scene = await openTeams(scratch, {
    grants: [NORTH, SOUTH, ADMINS, ...others.map((name) => teamGroup(name))],
  });
  const { hub, ids, settings } = scene;
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  const bob = await signedIn(hub, "bob", [SOUTH.group]);
  const ada = await signedIn(hub, "ada", ["admins"]);
  const none = await Promise.all(
    others.map((group) => signedIn(hub, `one-of-${group}`, [group])),
  );
  const isHidden = async () => {
    for (const person of [alice, ...none])
      expect(await idsOf(person)).toEqual([]);
    expect(await idsOf(bob)).toEqual([ids.south]);
    expect(await idsOf(ada)).toHaveLength(2);
    // Signing in still works, in the damaged team too.
    const late = await signedIn(hub, "late", [NORTH.group]);
    expect(await idsOf(late)).toEqual([]);
  };
  for (const how of Object.keys(DAMAGE)) {
    await scene.setTeam("north", [NORTH.group], ["north"]);
    expect(await idsOf(alice)).toEqual([ids.north]);
    scene.damage("north", how);
    await isHidden();
    expect(hub.admin.signIn().damagedTeams).toEqual(["north"]);
  }
  await hub.restart();
  await isHidden();
  // The step before going back to an earlier release.
  settings.groupGrants = [
    { ...NORTH, fleetScope: "none" },
    { ...SOUTH, fleetScope: "none" },
    ADMINS,
  ];
  await hub.restart();
  for (const person of [alice, bob]) expect(await idsOf(person)).toEqual([]);
  expect(await idsOf(ada)).toHaveLength(2);
}, 60_000);

test("whoever loses a machine is woken although the change cannot be carried to every partition yet", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  const { payload } = await alice.read("/feed/snapshot", "viewer.snapshot", {
    views: ["work"],
  });
  const { cursor } = payload as unknown as { cursor: string };
  const held = alice.read("/feed/changes", "viewer.changes", {
    cursor,
    waitMs: 20_000,
  });
  // This ends every call in flight, not only a held read.
  const woken: string[] = [];
  using _ = subscribed(hub, ["alice", "bob"], woken);
  const storage = hub.hub as { resumeGrants: typeof hub.hub.resumeGrants };
  const { resumeGrants } = storage;
  storage.resumeGrants = async () => ({ ok: false, code: "busy" });
  try {
    await expect(scene.setTeam("north", [NORTH.group], [])).rejects.toThrow();
    expect(woken).toEqual(["alice"]);
    expect(await held).toMatchObject({
      status: 200,
      payload: { reset: true },
    });
    expect(await idsOf(alice)).toEqual([]);
  } finally {
    storage.resumeGrants = resumeGrants;
  }
  // The next command carries what was left behind.
  expect(hub.hub.unconfirmedDirectoryGrants()).not.toEqual([]);
  await scene.setTeam("south", [SOUTH.group], ["south", "north"]);
  expect(hub.hub.unconfirmedDirectoryGrants()).toEqual([]);
  expect(await idsOf(alice)).not.toContain(ids.north);
});

test("what is only for whoever sees every machine stays refused to a team", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  const alice = await signedIn(hub, "alice", [NORTH.group]);
  const no = refused(403, "outside-scope");
  expect(await alice.read("/feed/health/use", "health.use")).toEqual(no);
  // Their own machine too: the list also tells of work that nobody named.
  for (const side of SIDES)
    expect(
      await alice.read("/feed/work/list", "work.list", {
        filter: { endedOn: { hostId: ids[side], outcome: "failed" } },
      }),
    ).toEqual(no);
});

test("a device hears of a proposal that waits on a machine of the person's team", async () => {
  using scratch = enrollmentScratch();
  const device = makeDevice();
  const sent: string[] = [];
  await using scene = await openTeams(scratch, {
    push: {
      vapid: makeVapid(scratch.directory),
      lookup: PUBLIC_DNS,
      coalesceMs: 10,
      sendRaw: async ({ pinned, body }) => {
        const { kind } = decryptPush(body, device);
        sent.push(`${pinned.url.pathname.slice(1)} ${kind}`);
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  const { hub } = scene;
  for (const [sub, group] of [
    ["alice", NORTH.group],
    ["bob", SOUTH.group],
    ["guest", "guests"],
  ] as const) {
    const person = await signedIn(hub, sub, [group]);
    expect(
      await person.read("/feed/push/subscribe", "push.subscribe", {
        endpoint: `https://fcm.googleapis.com/${sub}`,
        keys: device.keys,
        eventKinds: ["publication-waiting"],
      }),
    ).toMatchObject({ status: 200 });
  }
  const told = async () => {
    await pushOf(hub).flush();
    return sent.splice(0);
  };
  await told();
  await scene.propose("north");
  expect(await told()).toEqual(["alice publication-waiting"]);
  await scene.setTeam("south", [SOUTH.group], []);
  await scene.propose("south");
  expect(await told()).toEqual([]);
});

/** Where whoever sees every machine reads the names of accounts and runners. */
const NAMES_TO_THE_WHOLE_FLEET = [
  "host.capacity",
  "viewer.changes",
  "viewer.snapshot",
  "work.list",
  "work.show",
];

test.each<[string, readonly string[] | undefined]>([
  ["one team", ["north-people"]],
  ["both teams", ["north-people", "south-people"]],
  ["a group in no team", ["guests"]],
  ["nobody's group, but the trusted front", undefined],
  ["the administrators", ["admins"]],
])(
  "on every operation, the accounts and runners of the machines have no name for somebody of %s, unless they see every machine",
  async (who, groups) => {
    using scratch = enrollmentScratch();
    await using scene = await openTeams(scratch);
    const { hub } = scene;
    const north = await scene.failing("north");
    const south = await scene.failing("south");
    const person = await everyWay(hub, "somebody", groups);
    const cursors = await person.cursors();
    // The changes tell of all that is named from here on.
    await north();
    await south();
    for (const side of SIDES) await scene.naming(side);

    const named = new Map<string, Set<string>>();
    const texts: string[] = [];
    const asked = person.routes.filter(
      ({ route }) => !OWN_DEVICE.includes(route.name),
    );
    const works = [WAITING.north, WAITING.south, ...scene.namedWork];
    for (const workId of works) {
      const { repoId } = workId.includes(`:${WIDGETS.repositoryId}:`)
        ? WIDGETS
        : SECRETS;
      const names = {
        ...ABSENT,
        issue: workId,
        pull: PULL,
        repository: repoId,
      };
      for (const { at, payload } of questionsAbout(names, cursors, asked)) {
        // What names no work was asked beside the first.
        const isAsked =
          workId === WAITING.north || JSON.stringify(payload).includes(workId);
        if (!isAsked) continue;
        const { body } = await person.send(at, payload);
        texts.push(body);
        for (const name of SIDES.flatMap((side) => Object.values(NAMED[side])))
          if (body.includes(name)) {
            const found = named.get(at.route.name) ?? new Set();
            named.set(at.route.name, found.add(name));
          }
      }
    }
    if (who !== "the administrators") {
      expect(Object.fromEntries(named)).toEqual({});
      // Whoever sees the machine reads what became of the work all the same.
      if (groups?.includes("north-people"))
        for (const told of [
          "outside-scope: account [name not shown] of [name not shown] may not write",
          // The card of the Inbox says it too.
          '"No attempts remain: Fix the widget","attemptDecline":"outside-scope: account [name not shown]',
          "No agent is available for pickup. Its machine skips an agent until ",
          "(sample-model) is running",
        ])
          expect(texts.some((text) => text.includes(told))).toBe(true);
      return;
    }
    expect([...named.keys()].toSorted()).toEqual(NAMES_TO_THE_WHOLE_FLEET);
    const all = SIDES.flatMap((side) => Object.values(NAMED[side]));
    for (const route of ["viewer.snapshot", "work.list"])
      expect([...(named.get(route) ?? [])].toSorted()).toEqual(all.toSorted());
  },
  60_000,
);
