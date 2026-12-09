/**
 * The Linear dispatch source's assigner reads in two parts
 * (`assignmentActor`, `writeAccess`) answer what `assignedBy` answers for
 * the same history: the same person, trusted when a non-guest member of the
 * team, whether the standing comes from the history read or from a read of
 * the person alone.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { AssignerUnknown } from "../scripts/lib/tracker/assigner-unknown.ts";
import { parseTrackerConfig } from "../scripts/lib/tracker/config.ts";
import { linearTracker } from "../scripts/lib/tracker/linear.ts";

const ASSIGNEE = {
  id: "u-factory",
  email: "factory@example.com",
  displayName: "factory",
  name: "Factory",
};

type Actor = Record<string, unknown> | null;

const ACTORS: Record<string, Actor> = {
  member: {
    id: "u-member",
    name: "Member",
    guest: false,
    teams: { nodes: [{ key: "ENG" }] },
  },
  guest: {
    id: "u-guest",
    name: "Guest",
    guest: true,
    teams: { nodes: [{ key: "ENG" }] },
  },
  outsider: {
    id: "u-outsider",
    name: "Outsider",
    guest: false,
    teams: { nodes: [] },
  },
};

/** A workspace whose ENG-1 was assigned to the factory by `actor`; counts each request by operation. */
function workspace(actor: Actor) {
  const requests: string[] = [];
  const tracker = linearTracker({
    team: "ENG",
    states: parseTrackerConfig({}).states,
    transport: async (query, variables) => {
      const op = /query (\w+)/.exec(query)?.[1] ?? "";
      requests.push(op);
      if (op === "TrackerAssignmentHistory")
        return {
          issue: {
            assignee: ASSIGNEE,
            history: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: "h1",
                  createdAt: "2026-10-02T00:00:00.000Z",
                  toAssignee: ASSIGNEE,
                  actor,
                },
              ],
            },
          },
        };
      if (op === "TrackerTeamMember") {
        expect(variables).toEqual({ id: actor?.id, team: "ENG" });
        return { user: actor };
      }
      throw new Error(`unexpected ${op}`);
    },
  });
  const source = tracker.dispatchSource;
  if (source?.assignmentActor === undefined || source.writeAccess === undefined)
    throw new Error("the Linear dispatch source reads no assigner in parts");
  return {
    tracker,
    requests,
    actor: source.assignmentActor.bind(source),
    access: source.writeAccess.bind(source),
  };
}

afterEach(() => setSystemTime());

describe("the Linear assigner read in two parts", () => {
  for (const [kind, actor] of Object.entries(ACTORS))
    it(`answers a ${kind} assigner as assignedBy does`, async () => {
      setSystemTime(new Date("2026-11-10T12:00:00.000Z"));
      const read = workspace(actor);
      const whole = await read.tracker.assignedBy("ENG-1", ASSIGNEE.email);

      const who = await read.actor("ENG-1", ASSIGNEE.email);
      expect(who).toEqual({ id: whole.id, name: whole.name });
      // The history read carried the standing: no read of the person.
      expect(await read.access(who.id)).toBe(whole.trusted);
      expect(read.requests).not.toContain("TrackerTeamMember");

      // Later, the person is read alone, with the same answer.
      setSystemTime(new Date("2026-11-10T12:05:00.000Z"));
      expect(await read.access(who.id)).toBe(whole.trusted);
      expect(read.requests.at(-1)).toBe("TrackerTeamMember");
    });

  it("answers an assignment no user made as a definite absence", async () => {
    const read = workspace(null);
    const error = await read.actor("ENG-1", ASSIGNEE.email).catch((e) => e);
    expect(error).toBeInstanceOf(AssignerUnknown);
    expect(String(error.message)).toContain("made by no user");
  });

  it("reads the person again when the history read named someone else", async () => {
    const read = workspace(ACTORS.member ?? null);
    await read.actor("ENG-1", ASSIGNEE.email);
    expect(await read.access("u-member")).toBe(true);
    // The carried standing answers once; the next ask reads the person.
    expect(await read.access("u-member")).toBe(true);
    expect(read.requests.filter((r) => r === "TrackerTeamMember")).toHaveLength(
      1,
    );
  });
});
