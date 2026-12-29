// Scope: what the directory decides about teams, on each engine: one is
// replaced or removed as a whole, names shared machines that are enrolled, and
// gives a new grant revision to exactly the people that a change takes a
// machine from. A restart keeps all of it. A damaged row shows nothing and can
// be replaced or removed. A change by token names its revision and its key, a
// trial stores nothing, and a backup from before a change does not undo it.
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  TEAM_HISTORY_MS,
  type TeamRequest,
} from "../../packages/hub/src/storage/teams.ts";
import { recoverHubStorage } from "../../packages/hub/src/storage/index.ts";
import { DAMAGE } from "../packages/hub-teams-fixture.ts";
import {
  databaseAt,
  grant as hostGrant,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import {
  initial,
  open,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

const people = {
  blue: `oidc:${"1".repeat(64)}`,
  green: `oidc:${"2".repeat(64)}`,
};
type Group = keyof typeof people;
const grant = (group: string): GroupGrant => ({
  group,
  repositories: ["sample/widgets"],
  capabilities: ["health.read"],
  fleetScope: "team-scoped",
});
const OPERATOR = "operator";
/** The provider that the groups come from. Without one, a start ends every
 * session that signing in opened. */
const PROVIDER = { issuer: "https://id.example.test", groupClaim: "groups" };
const team = (teamId: string, groups: string[], hostIds: string[]) => ({
  teamId,
  groups,
  hostIds,
});

const setTeam = (
  hub: RecoveredHubStorage,
  { teamId, ...terms }: ReturnType<typeof team>,
  administrator: string,
) => hub.changeTeam({ teamId, terms, author: { administrator } });
const removeTeam = (
  hub: RecoveredHubStorage,
  teamId: string,
  administrator: string,
) => hub.changeTeam({ teamId, terms: null, author: { administrator } });

/** A change by Carol's token. */
const byToken = (
  idempotencyKey: string,
  expected: number | "none",
  { teamId, ...terms }: ReturnType<typeof team>,
  more: Partial<{
    readonly terms: null;
    readonly principalId: string;
    readonly mayStill: () => boolean;
  }> = {},
): TeamRequest => ({
  teamId,
  terms: more.terms === null ? null : terms,
  author: {
    principalId: more.principalId ?? "front:carol",
    tokenId: "7".repeat(32),
    idempotencyKey,
    expected,
    mayStill: more.mayStill ?? (() => true),
  },
});

async function signedIn(hub: RecoveredHubStorage) {
  await hub.adoptGroupGrants([grant("blue"), grant("green")], PROVIDER);
  for (const [index, group] of (["blue", "green"] as const).entries())
    expect(
      await hub.admitSession(
        {
          principalId: people[group],
          sessionHash: String(index + 4).repeat(64),
          signedInAtMs: 1,
          expiresAtMs: Date.UTC(2100, 0),
          groups: [group],
        },
        String(index + 4).repeat(32),
        {
          groupAccess: true,
          profile: { email: `${group}@example.test`, displayName: group },
        },
      ),
    ).toMatchObject({ ok: true });
}
const revisions = (hub: RecoveredHubStorage) =>
  (["blue", "green"] as Group[]).map(
    (group) => hub.findViewer(people[group])?.grantRevision,
  );

/** Shared machines `a`, `b` and `c`, a personal one, and one that has left. */
function machines(f: ReturnType<typeof recoveryFixture>) {
  for (const subject of ["a", "b", "c"])
    ownerEnrollment(f.db, { ...hostGrant, subject });
  for (const subject of ["mine", "retired"])
    ownerEnrollment(f.db, { ...hostGrant, subject });
  f.db.run(
    `UPDATE event_record SET body=json_set(body,'$.hostKind','personal')
    WHERE family='enrollment' AND entity='mine'`,
  );
  f.db.run(
    `UPDATE event_record SET body=json_set(body,'$.status','revoked')
    WHERE family='enrollment' AND entity='retired'`,
  );
}

test("a team is set, replaced and removed as a whole, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  let fence = initial;
  {
    using hub = await open(f);
    fence = hub.fence;
    expect(hub.teams()).toEqual([]);
    expect(
      await setTeam(
        hub,
        team("north", ["blue", "blue"], ["b", "a", "b"]),
        OPERATOR,
      ),
    ).toMatchObject({
      ok: true,
      changed: true,
      team: { groups: ["blue"], hostIds: ["a", "b"], revision: 1 },
    });
    // The same terms in another order are no change.
    expect(
      await setTeam(hub, team("north", ["blue"], ["a", "b"]), "another"),
    ).toMatchObject({ ok: true, changed: false, team: { actor: OPERATOR } });
    for (const [hostId, problem] of [
      ["absent", "no enrolled machine has the ID absent"],
      ["retired", "no enrolled machine has the ID retired"],
      [
        "mine",
        "mine is a personal machine, and a team has shared machines only",
      ],
    ] as const)
      expect(
        await setTeam(hub, team("north", ["blue"], ["a", hostId]), OPERATOR),
      ).toMatchObject({ ok: false, code: "outside-scope", problem });
    expect(hub.teams()).toMatchObject([{ hostIds: ["a", "b"], revision: 1 }]);
    await setTeam(hub, team("south", ["green"], ["c"]), OPERATOR);
    await setTeam(hub, team("north", ["blue"], ["a"]), OPERATOR);
  }
  {
    using hub = await open(f, {
      expectedFence: fence,
    });
    expect(hub.teams()).toMatchObject([
      { teamId: "north", hostIds: ["a"], revision: 2 },
      { teamId: "south", hostIds: ["c"], revision: 1 },
    ]);
    expect(await removeTeam(hub, "south", OPERATOR)).toMatchObject({
      ok: true,
      changed: true,
    });
    expect(await removeTeam(hub, "south", OPERATOR)).toMatchObject({
      ok: true,
      changed: false,
    });
    expect(await removeTeam(hub, "west", OPERATOR)).toMatchObject({
      ok: false,
      code: "not-found",
    });
    expect(hub.teams().map(({ teamId }) => teamId)).toEqual(["north"]);
    // The name goes on where it ended.
    expect(
      await setTeam(hub, team("south", ["green"], ["c"]), OPERATOR),
    ).toMatchObject({ team: { revision: 3 } });
  }
});

test("exactly the people that a change takes a machine from get a new revision, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  using hub = await open(f);
  await signedIn(hub);
  const set = async (...terms: Parameters<typeof team>) => {
    const change = await setTeam(hub, team(...terms), OPERATOR);
    assert(change.ok, JSON.stringify(change));
    return change.narrowed;
  };
  expect(await set("north", ["blue", "green"], ["a", "b"])).toEqual([]);
  expect(await set("south", ["green"], ["b", "c"])).toEqual([]);
  expect(revisions(hub)).toEqual([1, 1]);
  // Green still sees `b` in the other team.
  expect(await set("north", ["blue", "green"], ["a"])).toEqual([people.blue]);
  expect(revisions(hub)).toEqual([2, 1]);
  // A group that leaves a team loses all of its machines there.
  expect(await set("north", ["blue"], ["a"])).toEqual([people.green]);
  expect(revisions(hub)).toEqual([2, 2]);
  const removed = await removeTeam(hub, "south", OPERATOR);
  expect(removed).toMatchObject({ narrowed: [people.green] });
  expect(revisions(hub)).toEqual([2, 3]);
  // A changed mapping counts the machines of the teams too.
  await hub.adoptGroupGrants(
    [{ ...grant("blue"), fleetScope: "none" }, grant("green")],
    PROVIDER,
  );
  expect(revisions(hub)).toEqual([3, 3]);
  // Whoever has signed out holds nothing that could be taken.
  await hub.endSessions(people.blue, "4".repeat(64));
  await hub.adoptGroupGrants([grant("blue"), grant("green")], PROVIDER);
  await removeTeam(hub, "north", OPERATOR);
  expect(revisions(hub)).toEqual([3, 3]);
});

test.each(Object.keys(DAMAGE))(
  "a team row that is %s shows nothing, stops nothing, and can be replaced or removed",
  async (how) => {
    using f = recoveryFixture();
    machines(f);
    let fence = initial;
    /** Damage the newest row of north, as this store holds it. */
    const damage = (revision: number) => {
      using db = databaseAt(f.config.databasePath);
      const body = DAMAGE[how]?.({
        version: 1,
        ...team("north", ["blue"], ["a"]),
        status: "active",
        actor: OPERATOR,
        revision,
      });
      db.run(
        `UPDATE event_record SET body='${body}'
        WHERE family='team' AND entity='north' AND revision=${revision}`,
      );
    };
    {
      using hub = await open(f);
      fence = hub.fence;
      await signedIn(hub);
      await setTeam(hub, team("north", ["blue"], ["a"]), OPERATOR);
      await setTeam(hub, team("south", ["green"], ["c"]), OPERATOR);
      damage(1);
    }
    using hub = await open(f, { expectedFence: fence });
    const names = () => hub.teams().map(({ teamId }) => teamId);
    expect(names()).toEqual(["south"]);
    expect(hub.damagedTeams()).toEqual(["north"]);
    const damaged = await hub.damagedViewerRows(() => Promise.resolve());
    expect(Object.fromEntries(damaged)).toEqual({ team: 1 });
    // The way back to an earlier release, and the way forward again.
    for (const fleetScope of ["none", "team-scoped"] as const)
      expect(
        await hub.adoptGroupGrants(
          [
            { ...grant("blue"), fleetScope },
            { ...grant("green"), fleetScope },
          ],
          PROVIDER,
        ),
      ).toMatchObject({ ok: true, changed: true });
    // Other teams change, and the damaged row stays as it is.
    expect(
      await setTeam(hub, team("south", ["green"], ["b"]), OPERATOR),
    ).toMatchObject({ ok: true, narrowed: [people.green] });
    expect(hub.damagedTeams()).toEqual(["north"]);
    // The terms it had before are a change, at the revision after it.
    expect(
      await setTeam(hub, team("north", ["blue"], ["a"]), OPERATOR),
    ).toMatchObject({ ok: true, changed: true, team: { revision: 2 } });
    expect(names()).toEqual(["north", "south"]);
    expect(hub.damagedTeams()).toEqual([]);
    damage(2);
    expect(await removeTeam(hub, "north", OPERATOR)).toMatchObject({
      ok: true,
      changed: true,
      team: { status: "removed", revision: 3 },
    });
    expect(names()).toEqual(["south"]);
    expect(hub.damagedTeams()).toEqual([]);
  },
);

/** Every event and grant that the directory holds, and how far its log is. */
const held = (f: ReturnType<typeof recoveryFixture>) => {
  using db = databaseAt(f.config.databasePath);
  return ["event_record", "partition_head", "instance_root"].map((table) =>
    db.query(`SELECT * FROM ${table} ORDER BY 1,2`).all(),
  );
};

test("a change by token is made once on the revision it names, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  let fence = initial;
  const north = team("north", ["blue"], ["a"]);
  const wide = team("north", ["blue"], ["a", "b"]);
  const made = { ok: true, changed: true };
  const no = (code: string) => ({ ok: false, code });
  {
    using hub = await open(f);
    fence = hub.fence;
    const [one, two] = await Promise.all([
      hub.changeTeam(byToken("one", "none", north)),
      hub.changeTeam(byToken("two", "none", wide)),
    ]);
    expect([one, two]).toMatchObject([
      { ...made, team: { revision: 1, actor: "front:carol" } },
      no("stale-revision"),
    ]);
    const both = await Promise.all(
      ["three", "four"].map((key) => hub.changeTeam(byToken(key, 1, wide))),
    );
    expect(both).toMatchObject([
      { ...made, team: { revision: 2 } },
      no("stale-revision"),
    ]);
    // The same terms again are a change too: whoever made it is in the history.
    expect(await hub.changeTeam(byToken("five", 2, wide))).toMatchObject({
      ...made,
      team: { revision: 3 },
    });
  }
  using hub = await open(f, { expectedFence: fence });
  const before = held(f);
  // After a restart, and after later changes, a key has its first answer.
  expect(await hub.changeTeam(byToken("one", "none", north))).toMatchObject({
    ok: true,
    changed: false,
    team: { revision: 1, hostIds: ["a"] },
  });
  for (const other of [
    byToken("one", "none", wide),
    byToken("one", 3, north),
    byToken("one", "none", north, { terms: null }),
  ])
    expect(await hub.changeTeam(other)).toMatchObject(no("key-reused"));
  // The same lists in another order, or with a name twice, ask for the same.
  for (const hostIds of [
    ["b", "a"],
    ["a", "b", "a"],
  ])
    expect(
      await hub.changeTeam(
        byToken("three", 1, team("north", ["blue"], hostIds)),
      ),
    ).toMatchObject({ ok: true, changed: false, team: { revision: 2 } });
  expect(held(f)).toEqual(before);
  // Another person's same key is another one.
  expect(
    await hub.changeTeam(
      byToken("one", 3, north, { principalId: "front:dora" }),
    ),
  ).toMatchObject({ ...made, team: { revision: 4 } });
  expect(
    await hub.changeTeam(byToken("six", 4, north, { terms: null })),
  ).toMatchObject({ ...made, team: { status: "removed", revision: 5 } });
  // The old revision of a team that ended names nothing in the next one.
  expect(await hub.changeTeam(byToken("seven", 5, north))).toMatchObject(
    no("not-found"),
  );
  expect(await hub.changeTeam(byToken("eight", "none", north))).toMatchObject({
    ...made,
    team: { revision: 6 },
  });
});

test("a trial and a right that ended store nothing, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  using hub = await open(f);
  await signedIn(hub);
  await setTeam(hub, team("north", ["blue"], ["a", "b"]), OPERATOR);
  const before = held(f);
  const change = team("north", ["blue", "green"], ["b", "c"]);
  expect(hub.tryTeam(byToken("try", 1, change))).toEqual({
    ok: true,
    changed: false,
    groups: [
      { group: "blue", gains: ["c"], loses: ["a"] },
      { group: "green", gains: ["b", "c"], loses: [] },
    ],
    withoutGrant: [],
  });
  const ended = byToken("ended", 1, change, { mayStill: () => false });
  for (const answer of [hub.tryTeam(ended), await hub.changeTeam(ended)])
    expect(answer).toMatchObject({ ok: false, code: "grant-unavailable" });
  expect(held(f)).toEqual(before);
  expect(revisions(hub)).toEqual([1, 1]);
  expect(await hub.changeTeam(byToken("try", 1, change))).toMatchObject({
    ok: true,
    changed: true,
    narrowed: [people.blue],
  });
});

test("the history keeps a change for 24 months and the newest of each team, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  let nowMs = 1_000_000;
  using hub = await open(f, { now: () => nowMs });
  await hub.changeTeam(byToken("one", "none", team("north", ["blue"], ["a"])));
  await setTeam(hub, team("south", ["green"], ["c"]), OPERATOR);
  nowMs += 1_000;
  await hub.changeTeam(byToken("two", 1, team("north", ["blue"], ["b"])));
  const told = () =>
    hub
      .teamChanges(200)
      .map(({ teamId, revision, before }) => [
        teamId,
        revision,
        before?.hostIds ?? null,
      ]);
  expect(told()).toEqual([
    ["north", 2, ["a"]],
    ["north", 1, null],
    ["south", 1, null],
  ]);
  // The change before one is told where the page ends between the two.
  expect(hub.teamChanges(1)).toMatchObject([
    { teamId: "north", revision: 2, before: { hostIds: ["a"] } },
  ]);
  nowMs += TEAM_HISTORY_MS;
  await hub.changeTeam(byToken("three", 2, team("north", ["blue"], ["c"])));
  expect(told()).toEqual([
    ["north", 3, ["b"]],
    ["north", 2, ["a"]],
    ["north", 1, null],
    ["south", 1, null],
  ]);
  nowMs += 1_000;
  await hub.changeTeam(byToken("four", 3, team("north", ["blue"], [])));
  expect(told()).toEqual([
    ["north", 4, ["c"]],
    ["north", 3, ["b"]],
    // The last one from before the time is what stood when it began.
    ["north", 2, null],
    ["south", 1, null],
  ]);
  expect(hub.teams()).toMatchObject([{ revision: 4 }, { revision: 1 }]);
});

test("a backup from before a change gives no machine back, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  let fence = initial;
  {
    using hub = await open(f);
    fence = hub.fence;
    await signedIn(hub);
    await hub.changeTeam(
      byToken("wide", "none", team("north", ["blue"], ["a", "b"])),
    );
  }
  const databasePath = `${f.dir}/backup.sqlite`;
  f.db.query("VACUUM INTO ?").run(databasePath);
  {
    using hub = await open(f, { expectedFence: fence });
    fence = hub.fence;
    expect(
      await hub.changeTeam(byToken("less", 1, team("north", ["blue"], ["a"]))),
    ).toMatchObject({ ok: true, narrowed: [people.blue] });
  }
  const restored = await recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: fence,
      reason: "restore",
      now: () => 200,
    },
  );
  assert(restored.ok, JSON.stringify(restored));
  using hub = restored.value;
  expect(hub.teams()).toMatchObject([{ hostIds: ["a"], revision: 2 }]);
  expect(hub.findViewer(people.blue)?.grantRevision).toBe(2);
  expect(hub.teamChanges(200)).toHaveLength(2);
  // Its key still has the first answer, and nothing new is given meanwhile.
  expect(
    await hub.changeTeam(byToken("less", 1, team("north", ["blue"], ["a"]))),
  ).toMatchObject({ ok: true, changed: false, team: { revision: 2 } });
  const more = byToken("more", 2, team("north", ["blue"], ["a", "b"]));
  for (const answer of [hub.tryTeam(more), await hub.changeTeam(more)])
    expect(answer).toMatchObject({ ok: false, code: "quarantine-active" });
  expect(
    await hub.changeTeam(
      byToken("end", 2, team("north", [], []), { terms: null }),
    ),
  ).toMatchObject({ ok: true, team: { status: "removed" } });
});

test("a team and the teams together have a limit, also for the administrator, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  using hub = await open(f);
  const many = (count: number) =>
    Array.from({ length: count }, (_, n) => `g-${n}`);
  const invalid = (problem: string) => ({ ok: false, problem });
  for (const [wish, problem] of [
    [team("wide", many(21), []), "a team has 1 to 20 groups"],
    [team("wide", [], []), "a team has 1 to 20 groups"],
    [team("wide", ["blue"], many(201)), "a team has at most 200 machines"],
  ] as const)
    expect(await setTeam(hub, wish, OPERATOR)).toMatchObject(invalid(problem));
  // As many teams as there may be, one of them removed and one damaged.
  f.db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
    INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
    SELECT 'directory','team','t-' || i,1,'t-' || i,1,
      '{"version":1,"teamId":"t-' || i || '","groups":["g"],"hostIds":[],"actor":"operator","revision":1,"status":"' ||
      CASE i WHEN 1 THEN 'removed' WHEN 2 THEN 'unknown' ELSE 'active' END || '"}' FROM n`,
  );
  const more = (teamId: string) => team(teamId, ["blue"], ["a"]);
  expect(
    await hub.changeTeam(byToken("last", "none", more("last"))),
  ).toMatchObject({ ok: true });
  const full = invalid("the Hub keeps at most 200 teams");
  for (const answer of [
    await setTeam(hub, more("one-more"), OPERATOR),
    await setTeam(hub, more("t-1"), OPERATOR),
    hub.tryTeam(byToken("full", "none", more("one-more"))),
  ])
    expect(answer).toMatchObject(full);
  // Those there are can be changed, the damaged one too.
  expect(await setTeam(hub, more("t-2"), OPERATOR)).toMatchObject({ ok: true });
});

test("a key whose record is damaged is spent, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  let fence = initial;
  const north = byToken("one", "none", team("north", ["blue"], ["a"]));
  {
    using hub = await open(f);
    fence = hub.fence;
    await hub.changeTeam(north);
  }
  for (const body of ["{", '{"version":1}', "null"]) {
    f.db.run(
      `UPDATE event_record SET body='${body}' WHERE family='team-write'`,
    );
    using hub = await open(f, { expectedFence: fence });
    fence = hub.fence;
    expect(await hub.changeTeam(north)).toMatchObject({
      ok: false,
      code: "key-reused",
    });
    expect(hub.teams()).toMatchObject([{ revision: 1 }]);
  }
});
