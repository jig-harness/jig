import { describe, expect, test } from "bun:test";
import {
  fleetAccess,
  fleetScopeOn,
  hostAccess,
  type HeldAccess,
  holdsOn,
  hostsOn,
  joined,
  operatesOn,
  repositoriesWith,
  wholeFleetAccess,
  within,
} from "../access.ts";
import {
  groupAccess,
  type GroupGrant,
  groupsOf,
  type GroupTeam,
  narrows,
} from "../group-access.ts";
import { effectiveScope } from "../authority.ts";
import type { AccessPart, LiveViewerGrant } from "../ports.ts";

const X = "sample/widgets";
const Y = "sample/secrets";
const part = (
  repositories: string[],
  capabilities: AccessPart["capabilities"],
  visibleHostIds: string[] = [],
): AccessPart => ({
  repositories,
  capabilities,
  fleetScope: visibleHostIds.length ? "all" : "none",
  visibleHostIds,
});
const access = (...parts: AccessPart[]): HeldAccess => ({
  ...joined(parts),
  parts,
});

const reads = part([X], ["work.read"]);
const operates = part([Y], ["work.operate", "health.read"], ["host"]);

describe("parts never add up", () => {
  const both = access(reads, operates);

  test("a capability holds only on the repositories of a part that gives it", () => {
    expect(holdsOn(both, "work.read", X)).toBe(true);
    expect(holdsOn(both, "work.read", Y)).toBe(false);
    expect(holdsOn(both, "work.operate", X)).toBe(false);
    expect(repositoriesWith(both, "work.read")).toEqual([X]);
    expect(repositoriesWith(both, "work.read", "health.read")).toEqual([X, Y]);
  });

  test("two parts may give the two halves of one repository", () => {
    expect(operatesOn(both, Y)).toBe(false);
    expect(operatesOn(access(part([Y], ["work.read"]), operates), Y)).toBe(
      true,
    );
  });

  test("a host shows only beside the repositories of the part that shows it", () => {
    expect(hostsOn(both, X)).toEqual([]);
    expect(hostsOn(both, Y)).toEqual(["host"]);
    expect(fleetScopeOn(both, X)).toBe("none");
    expect(fleetScopeOn(both, Y)).toBe("all");
  });

  test.each([fleetAccess, wholeFleetAccess])(
    "a view of machines takes the capability and the hosts from one part",
    (view) => {
      expect(view(both)).toMatchObject({
        repositories: [Y],
        visibleHostIds: ["host"],
        parts: [operates],
      });
      const health = part([X], ["health.read"]);
      const hosts = part([Y], ["work.read"], ["host"]);
      expect(view(access(health, hosts))).toBeUndefined();
      expect(view(access(health, hosts, operates))).toMatchObject({
        parts: [operates],
      });
    },
  );

  test("access without parts is one grant", () => {
    const grant = joined([operates]);
    expect(fleetAccess(grant)).toBe(grant);
    expect(repositoriesWith(grant, "work.read")).toEqual([Y]);
    expect(hostsOn(grant, X)).toEqual(["host"]);
  });
});

test("a team is named only beside a right to read machines", async () => {
  const team = {
    ...part([X], ["work.read", "fleet.read"], ["host"]),
    fleetScope: "team-scoped" as const,
    teamIds: ["north"],
    expiresAtMs: 2,
  };
  const grant: LiveViewerGrant = {
    ...joined([team]),
    principalId: "oidc:one",
    principalKind: "human",
    expiresAtMs: 2,
    grantRevision: 1,
    scopeDigest: "",
    parts: [team],
  };
  const scopeFor = (capabilities: AccessPart["capabilities"]) =>
    effectiveScope(
      grant,
      { repositories: [X], capabilities },
      { visibleHostIds: ["host"] },
    );
  expect(await scopeFor(["work.read", "fleet.read"])).toMatchObject({
    teamIds: ["north"],
    visibleHostIds: ["host"],
  });
  const reading = await scopeFor(["work.read"]);
  expect(reading).toMatchObject({ teamIds: [], visibleHostIds: [] });
  expect(JSON.stringify(reading)).not.toContain("north");
});

describe("whether access is within another", () => {
  test("a pair or a host that is new is not", () => {
    const both = access(reads, operates);
    expect(within(access(reads), both)).toBe(true);
    expect(within(both, access(reads))).toBe(false);
    expect(within(access(part([X], ["work.operate"])), both)).toBe(false);
    expect(within(access(part([X], ["work.read"], ["host"])), both)).toBe(
      false,
    );
  });
});

describe("the mapping of groups", () => {
  const grant = {
    group: "readers",
    repositories: [X],
    capabilities: ["work.read"],
    fleetScope: "none",
  } as const;

  test("each mapped group is a part, and all repositories are those served now", () => {
    let served = [X];
    const { partsOf } = groupAccess(
      [grant, { ...grant, group: "everyone", repositories: "all" }],
      () => served,
    );
    served = [X, Y];
    expect(partsOf(["readers", "cooks", "everyone"])).toMatchObject([
      { repositories: [X] },
      { repositories: [X, Y] },
    ]);
    expect(partsOf(["cooks"])).toEqual([]);
  });

  test("a group that loses anything is narrower, and one that gains is not", () => {
    const wider = { ...grant, repositories: [X, Y] };
    const loses = (before: GroupGrant[], after: GroupGrant[]) =>
      narrows({ grants: before, teams: [] }, { grants: after, teams: [] }, [
        "readers",
      ]);
    expect(loses([grant], [grant])).toBe(false);
    expect(loses([grant], [wider])).toBe(false);
    expect(loses([wider], [grant])).toBe(true);
    expect(loses([grant], [])).toBe(true);
    expect(loses([], [grant])).toBe(false);
  });

  test("a claim that isn't a list of names gives none", () => {
    expect(groupsOf({ groups: ["a", "b"] }, "groups")).toMatchObject({
      groups: ["a", "b"],
    });
  });
});

describe("the teams of a group", () => {
  const grant = (group: string, changed: Partial<GroupGrant> = {}) =>
    ({
      group,
      repositories: [X],
      capabilities: ["work.read", "health.read"],
      fleetScope: "team-scoped",
      ...changed,
    }) satisfies GroupGrant;
  const team = (
    teamId: string,
    groups: string[],
    hostIds: string[],
  ): GroupTeam => ({ teamId, groups, hostIds });
  const TEAMS = [
    team("one", ["blue"], ["a"]),
    team("two", ["green"], ["b"]),
    team("three", ["blue", "red"], ["c", "a"]),
  ];

  test("a group's part has the machines of the teams that name it, decided now", () => {
    let teams = TEAMS;
    const { partsOf } = groupAccess(
      [
        grant("blue"),
        grant("green"),
        grant("lonely"),
        grant("plain", { fleetScope: "none" }),
        grant("every", { fleetScope: "all" }),
      ],
      () => [X],
      () => teams,
    );
    expect(partsOf(["blue", "green"])).toMatchObject([
      { teamIds: ["one", "three"], teamHostIds: ["a", "c"] },
      { teamIds: ["two"], teamHostIds: ["b"] },
    ]);
    expect(partsOf(["lonely"])).toMatchObject([
      { teamIds: [], teamHostIds: [] },
    ]);
    // A team lends nothing to a group whose grant shows no machine of a team.
    for (const part of partsOf(["plain", "every"]))
      expect(part).not.toHaveProperty("teamHostIds");
    // A team's group without a grant gives no access at all.
    expect(partsOf(["red"])).toEqual([]);
    teams = [];
    expect(partsOf(["blue"])).toMatchObject([{ teamHostIds: [] }]);
  });

  test("whoever loses a machine is narrower, and nobody else is", () => {
    const grants = [grant("blue"), grant("green")];
    const loses = (
      after: GroupTeam[],
      groups: string[],
      changed: readonly GroupGrant[] = grants,
    ) =>
      narrows(
        { grants, teams: TEAMS },
        { grants: changed, teams: after },
        groups,
      );
    const [one, two, three] = TEAMS as [GroupTeam, GroupTeam, GroupTeam];
    expect(loses(TEAMS, ["blue", "green"])).toBe(false);
    expect(
      loses([one, two, three, team("four", ["blue"], ["d"])], ["blue"]),
    ).toBe(false);
    // Another team still shows the machine.
    expect(loses([two, three], ["blue"])).toBe(false);
    expect(loses([one, two], ["blue"])).toBe(true);
    expect(loses([one, two], ["green"])).toBe(false);
    // The machine moves to a team of a group that the person has too.
    const moved = [one, team("two", ["green"], ["b", "c"])];
    expect(loses(moved, ["blue"])).toBe(true);
    expect(loses(moved, ["blue", "green"])).toBe(false);
    // Every machine is more than a team's, and none is less.
    expect(loses([], ["blue"], [grant("blue", { fleetScope: "all" })])).toBe(
      false,
    );
    expect(
      loses(TEAMS, ["blue"], [grant("blue", { fleetScope: "none" })]),
    ).toBe(true);
  });

  test("a change reads each group's machines once, however many rights and repositories", () => {
    let reads = 0;
    const counted = (teamId: string, groups: string[], hostIds: string[]) => ({
      teamId,
      groups,
      get hostIds() {
        reads++;
        return hostIds;
      },
    });
    const readsOf = (repositories: string[], hostIds: string[]) => {
      const grants = [grant("blue", { repositories })];
      const teams = [counted("one", ["blue"], hostIds)];
      const after = [...teams, counted("two", ["green"], ["z"])];
      reads = 0;
      expect(
        narrows({ grants, teams }, { grants, teams: after }, ["blue"]),
      ).toBe(false);
      return reads;
    };
    // Once before the change and once after it.
    expect(readsOf([X], ["a"])).toBe(2);
    expect(readsOf([X, Y], ["a", "b", "c", "d"])).toBe(2);
  });

  test("a machine of two groups shows the work of the group that shows it", () => {
    const blue = {
      ...part([X], ["health.read"], ["a", "c"]),
      fleetScope: "team-scoped",
    } as const;
    const green = {
      ...part([Y], ["health.read"], ["b", "c"]),
      fleetScope: "team-scoped",
    } as const;
    const both = access(blue, green);
    expect(hostAccess(both, "a")).toMatchObject({ repositories: [X] });
    expect(hostAccess(both, "b")).toMatchObject({ repositories: [Y] });
    expect(hostAccess(both, "c")).toMatchObject({ repositories: [Y, X] });
    expect(hostAccess(both, "d")).toBeUndefined();
    // Seeing work gives no view of the machine.
    const reads = { ...blue, capabilities: ["work.read"] } as const;
    expect(hostAccess(access(reads, green), "a")).toBeUndefined();
  });
});
