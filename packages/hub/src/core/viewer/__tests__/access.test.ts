import { describe, expect, test } from "bun:test";
import {
  fleetAccess,
  fleetScopeOn,
  type HeldAccess,
  holdsOn,
  hostsOn,
  joined,
  operatesOn,
  repositoriesWith,
  wholeFleetAccess,
  within,
} from "../access.ts";
import { groupAccess, groupsOf, narrows } from "../group-access.ts";
import type { AccessPart } from "../ports.ts";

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
    expect(narrows([grant], [grant], ["readers"])).toBe(false);
    expect(narrows([grant], [wider], ["readers"])).toBe(false);
    expect(narrows([wider], [grant], ["readers"])).toBe(true);
    expect(narrows([grant], [], ["readers"])).toBe(true);
    expect(narrows([], [grant], ["readers"])).toBe(false);
  });

  test("a claim that isn't a list of names gives none", () => {
    expect(groupsOf({ groups: ["a", "b"] }, "groups")).toMatchObject({
      groups: ["a", "b"],
    });
  });
});
