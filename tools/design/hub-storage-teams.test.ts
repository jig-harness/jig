// Scope: what the directory decides about teams, on each engine: one is
// replaced or removed as a whole, names shared machines that are enrolled, and
// gives a new grant revision to exactly the people that a change takes a
// machine from. A restart keeps all of it. A damaged row shows nothing and can
// be replaced or removed.
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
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
      await hub.setTeam(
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
      await hub.setTeam(team("north", ["blue"], ["a", "b"]), "another"),
    ).toMatchObject({ ok: true, changed: false, team: { actor: OPERATOR } });
    for (const [hostId, code] of [
      ["absent", "not-found"],
      ["retired", "not-found"],
      ["mine", "outside-scope"],
    ] as const)
      expect(
        await hub.setTeam(team("north", ["blue"], ["a", hostId]), OPERATOR),
      ).toMatchObject({ ok: false, code });
    expect(hub.teams()).toMatchObject([{ hostIds: ["a", "b"], revision: 1 }]);
    await hub.setTeam(team("south", ["green"], ["c"]), OPERATOR);
    await hub.setTeam(team("north", ["blue"], ["a"]), OPERATOR);
  }
  {
    using hub = await open(f, {
      expectedFence: fence,
    });
    expect(hub.teams()).toMatchObject([
      { teamId: "north", hostIds: ["a"], revision: 2 },
      { teamId: "south", hostIds: ["c"], revision: 1 },
    ]);
    expect(await hub.removeTeam("south", OPERATOR)).toMatchObject({
      ok: true,
      changed: true,
    });
    expect(await hub.removeTeam("south", OPERATOR)).toMatchObject({
      ok: true,
      changed: false,
    });
    expect(await hub.removeTeam("west", OPERATOR)).toMatchObject({
      ok: false,
      code: "not-found",
    });
    expect(hub.teams().map(({ teamId }) => teamId)).toEqual(["north"]);
    // The name goes on where it ended.
    expect(
      await hub.setTeam(team("south", ["green"], ["c"]), OPERATOR),
    ).toMatchObject({ team: { revision: 3 } });
  }
});

test("exactly the people that a change takes a machine from get a new revision, on each engine", async () => {
  using f = recoveryFixture();
  machines(f);
  using hub = await open(f);
  await signedIn(hub);
  const set = async (...terms: Parameters<typeof team>) => {
    const change = await hub.setTeam(team(...terms), OPERATOR);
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
  const removed = await hub.removeTeam("south", OPERATOR);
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
  await hub.removeTeam("north", OPERATOR);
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
      await hub.setTeam(team("north", ["blue"], ["a"]), OPERATOR);
      await hub.setTeam(team("south", ["green"], ["c"]), OPERATOR);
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
      await hub.setTeam(team("south", ["green"], ["b"]), OPERATOR),
    ).toMatchObject({ ok: true, narrowed: [people.green] });
    expect(hub.damagedTeams()).toEqual(["north"]);
    // The terms it had before are a change, at the revision after it.
    expect(
      await hub.setTeam(team("north", ["blue"], ["a"]), OPERATOR),
    ).toMatchObject({ ok: true, changed: true, team: { revision: 2 } });
    expect(names()).toEqual(["north", "south"]);
    expect(hub.damagedTeams()).toEqual([]);
    damage(2);
    expect(await hub.removeTeam("north", OPERATOR)).toMatchObject({
      ok: true,
      changed: true,
      team: { status: "removed", revision: 3 },
    });
    expect(names()).toEqual(["south"]);
    expect(hub.damagedTeams()).toEqual([]);
  },
);
