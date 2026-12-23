/**
 * `do-item`'s claim: refused when another session holds the issue, written
 * and re-read otherwise, standing down when another claim landed first;
 * over an in-memory tracker, then over the GitHub and Linear adapters'
 * fake transports, and the reads and write each adapter adds for it.
 */
import { describe, expect, it } from "bun:test";
import { cli, FIXTURE } from "./claim-cli.ts";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  type ClaimTracker,
  claimIssue,
} from "../../../../packages/harness/src/shared/pickup/claim.ts";
import {
  claimMarkerBody,
  readClaimMarker,
  readClaimOutcome,
} from "../../../../packages/harness/src/shared/pickup/claim-marker.ts";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import {
  type LinearTransport,
  linearTracker,
} from "../../../../packages/harness/src/shared/tracker/linear.ts";
import {
  type StateNames,
  stateNameIn,
  type TrackerUser,
} from "../../../../plugin/shared/tracker/port.ts";
import {
  conn,
  gitHub,
  issueNode,
  oneIssue,
  writes,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  FACTORY,
  issue,
  jira,
  MEMBER,
  routes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";

const ME: TrackerUser = { id: "u-me", name: "factory" };
const DANA: TrackerUser = { id: "u-dana", name: "dana" };
const STATES = parseTrackerConfig({}).states;

/** One issue held in memory; `onWrite` runs after each write, as a racing claim would. */
function memory(
  state: string,
  holders: TrackerUser[],
  onWrite?: (issue: { state: string; holders: TrackerUser[] }) => void,
  states: StateNames = STATES,
) {
  const held = { state, holders: [...holders] };
  const log: string[] = [];
  const tracker: ClaimTracker = {
    stateName: stateNameIn(states),
    viewer: async () => ME,
    poolIssue: async (key) => ({
      identifier: key,
      title: "t",
      url: null,
      priority: 0,
      type: null,
      size: null,
      createdAt: "2026-10-01T00:00:00Z",
      state: { id: held.state, name: held.state, type: "unstarted" },
      assignee: held.holders[0] ?? null,
      labels: [],
      isEpic: false,
      hasOpenChildren: false,
      truncated: [],
    }),
    assignees: async () => [...held.holders],
    assign: async (_key, user) => {
      log.push(`assign ${user.name}`);
      held.holders = [user];
      onWrite?.(held);
    },
    transition: async (_key, s) => {
      log.push(`transition ${s}`);
      held.state = states[s] ?? held.state;
      onWrite?.(held);
    },
  };
  return { tracker, log, held };
}

describe("claimIssue", () => {
  it.each([{ isEpic: true }, { hasOpenChildren: true }, { hasChildren: true }])(
    "refuses to claim an epic before writing",
    async (facts) => {
      const { tracker, log } = memory("Todo", []);
      const poolIssue = tracker.poolIssue;
      tracker.poolIssue = async (key) => {
        const issue = await poolIssue(key);
        return issue === null ? null : { ...issue, ...facts };
      };
      expect(await claimIssue(tracker, "#5")).toMatchObject({
        outcome: "refused",
        why: "epic",
        reason: "#5 is an epic; epics are worked through their children",
      });
      expect(log).toEqual([]);
    },
  );

  it("refuses an issue whose pull request is open, writing nothing", async () => {
    const states = parseTrackerConfig({
      issue_tracker: { states: { pr_open: "Awaiting Review" } },
    }).states;
    const { tracker, log } = memory("Awaiting Review", [], undefined, states);
    expect(await claimIssue(tracker, "#5")).toEqual({
      outcome: "refused",
      issue: "#5",
      why: "pr_open",
      reason: "#5 is Awaiting Review: its pull request is open",
    });
    expect(log).toEqual([]);
  });

  it("refuses an issue the projection blocked, from the state the claim itself reads", async () => {
    const states = parseTrackerConfig({
      issue_tracker: { states: { blocked: "Blocked" } },
    }).states;
    const { tracker, log } = memory("Blocked", [], undefined, states);
    const out = await claimIssue(tracker, "#5");
    expect(out).toMatchObject({
      outcome: "refused",
      issue: "#5",
      why: "blocked",
    });
    expect(log).toEqual([]);
  });

  it("refuses an issue already in progress, writing nothing", async () => {
    const { tracker, log } = memory("In Progress", []);
    expect(await claimIssue(tracker, "#5")).toEqual({
      outcome: "refused",
      issue: "#5",
      why: "in_progress",
      reason: "#5 is already In Progress: another session holds it",
    });
    expect(log).toEqual([]);
  });

  it("refuses an issue assigned to anyone else, writing nothing", async () => {
    const { tracker, log } = memory("Todo", [ME, DANA]);
    const result = await claimIssue(tracker, "#5");
    expect(result).toMatchObject({ outcome: "refused", why: "assigned" });
    expect(result.outcome === "refused" && result.reason).toBe(
      "#5 is assigned to dana, not to factory",
    );
    expect(log).toEqual([]);
  });

  it("claims a todo issue assigned to nobody: assigns it, then starts it", async () => {
    const { tracker, log, held } = memory("Todo", []);
    expect(await claimIssue(tracker, "#5")).toEqual({
      outcome: "claimed",
      issue: "#5",
      claimant: ME,
      state: "In Progress",
    });
    expect(log).toEqual(["assign factory", "transition in_progress"]);
    expect(held).toEqual({ state: "In Progress", holders: [ME] });
  });

  it("claims a todo issue already assigned to itself without assigning it again", async () => {
    const { tracker, log } = memory("Todo", [ME]);
    expect((await claimIssue(tracker, "#5")).outcome).toBe("claimed");
    expect(log).toEqual(["transition in_progress"]);
  });

  it.each([
    [2, { hasChildren: true }, { outcome: "refused", why: "epic" }, []],
    [
      3,
      { hasChildren: true },
      {
        outcome: "stood_down",
        reason: "#5 is an epic; epics are worked through their children",
      },
      ["assign factory"],
    ],
    [2, { assignee: DANA }, { outcome: "refused", why: "assigned" }, []],
    [
      3,
      { assignee: DANA },
      {
        outcome: "stood_down",
        reason: "#5 is assigned to dana, not to factory",
      },
      ["assign factory"],
    ],
  ])(
    "refuses or stands down when a fresh read changes",
    async (at, change, outcome, log) => {
      const { tracker, log: writes } = memory("Todo", []);
      const poolIssue = tracker.poolIssue;
      let reads = 0;
      tracker.poolIssue = async (key) => {
        const issue = await poolIssue(key);
        return issue === null || ++reads !== at
          ? issue
          : { ...issue, ...change };
      };
      expect(await claimIssue(tracker, "#5")).toMatchObject(outcome);
      expect(writes).toEqual(log);
    },
  );

  it("stands down before transition when its assignment disappeared", async () => {
    const { tracker, log } = memory("Todo", []);
    const assignees = tracker.assignees;
    let reads = 0;
    tracker.assignees = async (key) => {
      reads += 1;
      return reads === 3 ? [] : assignees(key);
    };
    expect(await claimIssue(tracker, "#5")).toEqual({
      outcome: "stood_down",
      issue: "#5",
      reason: "another claim landed first: #5 is no longer assigned to factory",
    });
    expect(log).toEqual(["assign factory"]);
  });

  it("stands down when the re-read shows another assignee", async () => {
    const { tracker } = memory("Todo", [], (held) => {
      // Another session's claim lands between this one's writes and its re-read.
      if (held.state === "In Progress") held.holders = [DANA];
    });
    expect(await claimIssue(tracker, "#5")).toEqual({
      outcome: "stood_down",
      issue: "#5",
      reason: "another claim landed first: #5 is now assigned to dana",
    });
  });

  describe("with claim_from", () => {
    const todoOnly = { claimFrom: ["todo"] as const };

    it("claims an item in a listed state", async () => {
      const { tracker } = memory("Todo", []);
      expect(
        (await claimIssue(tracker, "#5", { claimFrom: ["todo"] })).outcome,
      ).toBe("claimed");
    });

    it("refuses an item in backlog, naming the state and the allowed ones, writing nothing", async () => {
      const { tracker, log } = memory("Backlog", []);
      expect(
        await claimIssue(tracker, "#5", { claimFrom: [...todoOnly.claimFrom] }),
      ).toMatchObject({
        outcome: "refused",
        issue: "#5",
        why: "state",
        reason:
          "#5 is in Backlog (backlog); do_item.claim_from lets work start only from todo (Todo)",
      });
      expect(log).toEqual([]);
    });

    it("refuses an item in a side state with a canonical name outside the list, writing nothing", async () => {
      const { tracker, log } = memory("In Review", []);
      const result = await claimIssue(tracker, "#5", { claimFrom: ["todo"] });
      expect(result).toMatchObject({ outcome: "refused", why: "state" });
      expect(log).toEqual([]);
    });

    it("refuses a status that maps to no canonical state, writing nothing", async () => {
      const { tracker, log } = memory("Blocked", []);
      const result = await claimIssue(tracker, "#5", { claimFrom: ["todo"] });
      expect(result).toMatchObject({ outcome: "refused", why: "state" });
      expect(result.outcome === "refused" && result.reason).toContain(
        "maps to no canonical state",
      );
      expect(log).toEqual([]);
    });

    it("unset, claims from any state but in progress", async () => {
      for (const state of ["Backlog", "Blocked"]) {
        const { tracker } = memory(state, []);
        expect((await claimIssue(tracker, "#5")).outcome).toBe("claimed");
      }
    });
  });

  it("stands down when the re-read shows the issue moved out of progress", async () => {
    const { tracker } = memory("Todo", [ME], (held) => {
      held.state = "Backlog";
    });
    expect(await claimIssue(tracker, "#5")).toMatchObject({
      outcome: "stood_down",
      reason: "another change landed first: #5 is now Backlog, not In Progress",
    });
  });
});

describe("GitHub adapter: claiming", () => {
  /** Issue #5 on a fake GitHub that applies the claim's writes. */
  function world(labels: string[], logins: string[], race?: string) {
    let state = { labels, logins };
    const user = (login: string) => ({ id: `U_${login}`, login });
    const fake = gitHub((c) => {
      if (c.op === "TrackerViewer") return { viewer: user("factory") };
      if (c.op === "TrackerAssignees")
        return {
          repository: {
            issue: {
              id: "I_5",
              assignees: {
                totalCount: state.logins.length,
                nodes: state.logins.map(user),
              },
            },
          },
        };
      if (c.op === "TrackerIssue")
        return oneIssue(
          issueNode({
            number: 5,
            labels: state.labels,
            assignee: state.logins[0] ?? null,
            extra: { subIssues: conn([]) },
          }),
        );
      if (c.op === "TrackerLabels")
        return {
          repository: { labels: conn([{ id: "LA_ip", name: "In Progress" }]) },
        };
      if (c.op === "TrackerAssign") {
        const ids = (c.variables.input as { assigneeIds: string[] })
          .assigneeIds;
        state = { ...state, logins: ids.map((id) => id.slice(2)) };
        return { updateIssue: { issue: { id: "I_5" } } };
      }
      if (c.op === "TrackerAddLabels") {
        state = {
          labels: [...state.labels, "In Progress"],
          logins: race === undefined ? state.logins : [race],
        };
        return { addLabelsToLabelable: { clientMutationId: null } };
      }
      throw new Error(`unexpected ${c.op}`);
    });
    return { ...fake, now: () => state };
  }

  it("claims a todo issue assigned to nobody", async () => {
    const w = world([], []);
    expect((await claimIssue(w.t, "#5")).outcome).toBe("claimed");
    expect(writes(w.calls)).toEqual(["TrackerAssign", "TrackerAddLabels"]);
    expect(w.calls.find((c) => c.op === "TrackerAssign")?.variables).toEqual({
      input: { id: "I_5", assigneeIds: ["U_factory"] },
    });
    expect(w.now()).toEqual({ labels: ["In Progress"], logins: ["factory"] });
  });

  it("refuses an issue in progress or assigned to another login", async () => {
    const started = world(["In Progress"], ["factory"]);
    expect((await claimIssue(started.t, "#5")).outcome).toBe("refused");
    const taken = world([], ["dana"]);
    expect(await claimIssue(taken.t, "#5")).toMatchObject({
      outcome: "refused",
      why: "assigned",
    });
    expect([...writes(started.calls), ...writes(taken.calls)]).toEqual([]);
  });

  it("stands down when another login took the issue before the re-read", async () => {
    const w = world([], ["factory"], "dana");
    expect(await claimIssue(w.t, "#5")).toMatchObject({
      outcome: "stood_down",
      reason: "another claim landed first: #5 is now assigned to dana",
    });
  });

  it("refuses to read assignees it cannot read in full", async () => {
    const { t } = gitHub(() => ({
      repository: {
        issue: {
          id: "I_5",
          assignees: { totalCount: 11, nodes: [{ id: "U_a", login: "a" }] },
        },
      },
    }));
    await expect(t.assignees("#5")).rejects.toThrow(
      "could not be read in full",
    );
  });
});

describe("tracker.ts claim", () => {
  it("exits 0 with the claim, 3 on a refusal and 4 on a stand-down, printing the reason", async () => {
    const claimed = await cli([], []);
    expectSpawnExit(claimed, 0);
    expect(JSON.parse(claimed.stdout).outcome).toBe("claimed");

    const refused = await cli(["In Progress"], ["dana"]);
    expectSpawnExit(refused, 3);
    expect(refused.stderr).toContain("#5 is already In Progress");

    const stood = await cli([], [], "dana");
    expectSpawnExit(stood, 4);
    expect(stood.stderr).toContain("another claim landed first");
  });

  it("refuses an item outside do_item.claim_from with exit 3, writing nothing", async () => {
    const out = await cli([], [], undefined, {
      committed: "do_item:\n  claim_from: [in_review]\n",
    });
    expectSpawnExit(out, 3);
    expect(JSON.parse(out.stdout)).toMatchObject({
      outcome: "refused",
      why: "state",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    expect(out.writes).toEqual([]);
  });

  it("ignores a do_item.claim_from only the working tree sets", async () => {
    const out = await cli([], [], undefined, {
      overlay: "do_item:\n  claim_from: [in_review]\n",
      committed: "",
    });
    expectSpawnExit(out, 0);
    expect(JSON.parse(out.stdout).outcome).toBe("claimed");
  });

  it("refuses a branch-edited state mapping that would admit a blocked item", async () => {
    const out = await cli(["Blocked"], [], undefined, {
      committed:
        "  states: { blocked: Blocked }\ndo_item:\n  claim_from: [todo]\n",
      overlay: "  states: { todo: Blocked }\n",
    });
    expectSpawnExit(out, 3);
    expect(out.stderr).toContain("issue_tracker.states");
    expect(out.writes).toEqual([]);
  });

  it("keeps the pinned remote's claim policy when the branch selects a fork", async () => {
    const out = await cli([], [], undefined, {
      committed: "do_item:\n  claim_from: [in_review]\n",
      overlay: "repository:\n  remote: fork\n",
      fork: { pinned: true },
    });
    expectSpawnExit(out, 3);
    expect(JSON.parse(out.stdout)).toMatchObject({ why: "state" });
    expect(out.writes).toEqual([]);
  });

  it("refuses to choose between remotes using the working tree", async () => {
    const out = await cli([], [], undefined, {
      committed: "do_item:\n  claim_from: [in_review]\n",
      overlay: "repository:\n  remote: fork\n",
      fork: { pinned: false },
    });
    expectSpawnExit(out, 3);
    expect(out.stderr).toContain("jig.policyRemote");
    expect(out.writes).toEqual([]);
  });

  it("posts the claim marker before the claim's writes with do_item.claim_marker", async () => {
    const out = await cli([], [], undefined, {
      committed: "do_item:\n  claim_marker: true\n",
      env: { CLAUDE_CODE_SESSION_ID: "session-1" },
    });
    expectSpawnExit(out, 0);
    expect(JSON.parse(out.stdout)).toMatchObject({
      outcome: "claimed",
      marker: { posted: true, confirmed: true },
    });
    const comment = out.writes.find((w) => w.startsWith("TrackerComment "));
    expect(comment).toBeDefined();
    expect(comment).toContain("<!-- jig-claim -->");
    expect(comment).toContain('"kind":"tracker-claim-marker"');
    expect(comment).toContain('"session":"session-1"');
    expect(comment).toContain("Claimed by factory · session session-1");
    expect(
      readClaimMarker((comment as string).slice("TrackerComment ".length)),
    ).toMatchObject({ session: "session-1", claimant: "factory" });
    // The marker comes first, then the claim's own writes, then its outcome.
    expect(out.writes.slice(0, 3)).toEqual([
      comment as string,
      "TrackerAssign",
      "TrackerAddLabels",
    ]);
    expect(out.writes).toHaveLength(4);
    expect(
      readClaimOutcome(
        (out.writes[3] as string).slice("TrackerComment ".length),
      ),
    ).toMatchObject({ outcome: "claimed" });
  });

  it("refuses with exit 3, writing nothing to the item, when another claim's marker is earlier", async () => {
    const theirs = claimMarkerBody({
      attempt: "other-host",
      session: "session-2",
      branch: "main",
      claimant: "factory",
      at: new Date().toISOString(),
    });
    const out = await cli([], [], undefined, {
      committed: "do_item:\n  claim_marker: true\n",
      comments: [
        {
          id: "IC_0",
          body: theirs,
          createdAt: new Date(Date.now() - 60_000).toISOString(),
          authorAssociation: "MEMBER",
          author: { login: "writer", id: "U_writer" },
          viewerDidAuthor: false,
        },
      ],
    });
    expectSpawnExit(out, 3);
    expect(JSON.parse(out.stdout)).toMatchObject({
      outcome: "refused",
      why: "marker",
    });
    expect(out.stderr).toContain("another claim's marker on #5 is earlier");
    // Its own marker posted, its release recorded, then the marker withdrawn; the item untouched.
    expect(out.writes.map((w) => w.split(" ")[0])).toEqual([
      "TrackerComment",
      "TrackerComment",
      "TrackerDeleteComment",
    ]);
    expect(
      readClaimOutcome(
        (out.writes[1] as string).slice("TrackerComment ".length),
      ),
    ).toMatchObject({ outcome: "released" });
  });

  it("refuses with exit 3, writing nothing, when its marker cannot be posted", async () => {
    const out = await cli([], [], undefined, {
      committed: "do_item:\n  claim_marker: true\n",
      failComment: true,
    });
    expectSpawnExit(out, 3);
    expect(JSON.parse(out.stdout)).toMatchObject({
      outcome: "refused",
      why: "marker",
    });
    expect(out.stderr).toContain("could not be posted");
    expect(out.writes).toEqual([]);
  });

  it("posts no marker without do_item.claim_marker", async () => {
    const out = await cli([], []);
    expectSpawnExit(out, 0);
    expect(JSON.parse(out.stdout).marker).toBeUndefined();
    expect(out.writes.some((w) => w.startsWith("TrackerComment"))).toBe(false);
  });

  describe("the preflight command", () => {
    // The command is read from the default branch, never the working tree.
    const claimWith = (committed: string, env: Record<string, string> = {}) =>
      cli([], [], undefined, { committed, env });
    const preflight = (command: string) =>
      `do_item:\n  preflight_command: ${JSON.stringify(command)}\n`;
    // The tracker's mock answers the claim's own reads; these run the real script.
    const run = (mode: string, env: Record<string, string> = {}) =>
      claimWith(preflight(`bun ${JSON.stringify(FIXTURE)} ${mode}`), env);

    it("runs it with the issue's JSON on stdin, and claims when it exits 0", async () => {
      const out = await run("save");
      expectSpawnExit(out, 0);
      expect(JSON.parse(out.stdout).outcome).toBe("claimed");
      expect(JSON.parse(out.seen as string)).toMatchObject({
        found: true,
        identifier: "#5",
      });
      expect(out.writes.length).toBeGreaterThan(0);
    });

    it("refuses on exit 3 with its first line as the reason, writing nothing", async () => {
      const out = await run("refuse");
      expectSpawnExit(out, 3);
      expect(JSON.parse(out.stdout)).toMatchObject({
        outcome: "refused",
        why: "preflight",
      });
      expect(out.stderr).toContain("other repo");
      expect(out.stderr).not.toContain("more");
      expect(out.writes).toEqual([]);
    });

    it("refuses on any other exit, naming it, writing nothing", async () => {
      const out = await run("fail");
      expectSpawnExit(out, 3);
      expect(out.stderr).toContain("failed (exit 2: broke)");
      expect(out.writes).toEqual([]);
    });

    it("refuses a command still running past the deadline, writing nothing", async () => {
      const out = await run("hang", {
        JIG_DO_ITEM_PREFLIGHT_TIMEOUT_SEC: "1",
      });
      expectSpawnExit(out, 3);
      expect(out.stderr).toContain("still running after 1s");
      expect(out.writes).toEqual([]);
    });

    it("refuses a malformed deadline instead of running unbounded", async () => {
      const out = await run("ok", {
        JIG_DO_ITEM_PREFLIGHT_TIMEOUT_SEC: "0",
      });
      expectSpawnExit(out, 3);
      expect(out.stderr).toContain("JIG_DO_ITEM_PREFLIGHT_TIMEOUT_SEC");
      expect(out.writes).toEqual([]);
    });

    it("fails the claim, writing nothing, when the setting is not a command", async () => {
      const out = await claimWith("do_item:\n  preflight_command: 5\n");
      expectSpawnExit(out, 1);
      expect(out.stderr).toContain("do_item.preflight_command");
      expect(out.writes).toEqual([]);
    });

    describe("of the base the default branch routes the item to", () => {
      const routed =
        "pull_requests:\n  base_rules:\n    - when: {labels: [program]}\n      base: next\n";
      const bases = {
        next: preflight(`bun ${JSON.stringify(FIXTURE)} refuse`),
      };
      /**
       * A `gh` whose forge applies the rule types `rules` to `next` (`null`:
       * it fails), or `later` from the second time it is asked, and has the
       * branch only where `exists`.
       */
      const forge = (
        rules: string[] | null,
        { later = rules, exists = true } = {},
      ) => {
        const dir = mkdtempSync(join(tmpdir(), "jig-claim-gh-"));
        writeFakeProgram(
          join(dir, "gh"),
          `#!/usr/bin/env bun
const { existsSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const asked = ${JSON.stringify(join(dir, "asked"))};
if (args[0] === "repo" && args[2] === "acme/app") console.log(JSON.stringify({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } }));
else if (${JSON.stringify(rules)} !== null && (args[1] ?? "").startsWith("repos/acme/app/rules/branches/next")) {
  const rules = existsSync(asked) ? ${JSON.stringify(later ?? [])} : ${JSON.stringify(rules ?? [])};
  writeFileSync(asked, "");
  console.log(JSON.stringify(rules.map((type) => ({ type }))));
} else if (${exists} && args[1] === "repos/acme/app/git/ref/heads/next")
  console.log(JSON.stringify({ object: { sha: "a".repeat(40) } }));
else { console.error("HTTP 500"); process.exit(1); }
`,
        );
        return { PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` };
      };

      it("runs it where the forge takes changes into that base by pull request only", async () => {
        const out = await cli(["program"], [], undefined, {
          committed: routed,
          bases,
          env: forge(["pull_request"]),
        });
        expectSpawnExit(out, 3);
        expect(out.stderr).toContain("other repo");
        expect(JSON.parse(out.stdout)).toMatchObject({ why: "preflight" });
        expect(out.writes).toEqual([]);
        // An item no rule routes stays on the default branch, which sets none.
        const other = await cli([], [], undefined, {
          committed: routed,
          bases,
          env: forge(["pull_request"]),
        });
        expectSpawnExit(other, 0);
        expect(JSON.parse(other.stdout).outcome).toBe("claimed");
      });

      it("keeps the default branch's where the base takes direct pushes", async () => {
        const out = await cli(["program"], [], undefined, {
          committed: routed,
          bases,
          env: forge(["deletion"]),
        });
        expectSpawnExit(out, 0);
        expect(JSON.parse(out.stdout).outcome).toBe("claimed");
      });

      it("takes the claim settings and the command from one snapshot of the base", async () => {
        const out = await cli(["program"], [], undefined, {
          committed: routed,
          bases,
          // Asked twice, the forge would send the command back to the default branch.
          env: forge(["pull_request"], { later: ["deletion"] }),
        });
        expectSpawnExit(out, 3);
        expect(out.stderr).toContain("other repo");
        expect(JSON.parse(out.stdout)).toMatchObject({ why: "preflight" });
        expect(out.writes).toEqual([]);
      });

      it("refuses, writing nothing, when the item is relabelled while the claim is checked", async () => {
        const labels = ["program"];
        let reads = 0;
        const out = await cli(labels, [], undefined, {
          committed: routed,
          bases: { next: "" },
          env: forge(["pull_request"]),
          beforeReply: async (operation) => {
            if (operation === "TrackerIssue" && ++reads === 2)
              labels.splice(0, 1, "other");
          },
        });
        expectSpawnExit(out, 3);
        expect(out.stderr).toContain("changed while the claim was checked");
        expect(out.writes).toEqual([]);
      });

      it("refuses, writing nothing, when the base does not exist, whose rules read as none", async () => {
        const out = await cli(["program"], [], undefined, {
          committed: routed,
          bases: { other: "" },
          env: forge([], { exists: false }),
        });
        expectSpawnExit(out, 3);
        expect(out.stderr).toContain("the branch next of acme/app");
        expect(out.writes).toEqual([]);
      });

      it("refuses, writing nothing, when the forge cannot say", async () => {
        const out = await cli(["program"], [], undefined, {
          committed: routed,
          bases,
          env: forge(null),
        });
        expectSpawnExit(out, 3);
        expect(out.writes).toEqual([]);
      });
    });

    it("carries the item's updatedAt on a refusal, for the dispatcher's hold", async () => {
      const out = await run("refuse");
      expectSpawnExit(out, 3);
      expect(JSON.parse(out.stdout).updatedAt).toBe("2026-01-02T00:00:00Z");
    });

    it("never runs a command only the working tree sets", async () => {
      const out = await cli([], [], undefined, {
        committed: "",
        overlay: preflight(`bun ${FIXTURE} refuse`),
      });
      expectSpawnExit(out, 0);
      expect(JSON.parse(out.stdout).outcome).toBe("claimed");
    });

    it("refuses, writing nothing, when the working tree sets a command and no default branch can be read", async () => {
      const out = await cli([], [], undefined, {
        overlay: preflight(`bun ${FIXTURE} ok`),
      });
      expectSpawnExit(out, 3);
      expect(out.stderr).toContain("read from the branch the work merges into");
      expect(out.writes).toEqual([]);
    });
  });
});

describe("Linear adapter: claiming", () => {
  function world(
    stateName: string,
    assignee: TrackerUser | null,
    race = false,
    omitAllChildren = false,
  ) {
    let state = { stateName, assignee };
    const calls: string[] = [];
    const STATE_IDS: Record<string, string> = {
      Todo: "s-todo",
      "In Progress": "s-ip",
    };
    const transport: LinearTransport = async (query, variables) => {
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";
      calls.push(op);
      const user = (u: TrackerUser | null) =>
        u === null ? null : { id: u.id, name: u.name };
      switch (op) {
        case "TrackerViewer":
          return { viewer: user(ME) };
        case "TrackerAssignee":
          return { issue: { id: "uuid-4", assignee: user(state.assignee) } };
        case "TrackerPoolIssue":
          return {
            issue: {
              identifier: "ENG-4",
              title: "t",
              url: null,
              priority: 0,
              createdAt: "2026-09-01T00:00:00.000Z",
              state: {
                id: STATE_IDS[state.stateName],
                name: state.stateName,
                type: "unstarted",
              },
              assignee: user(state.assignee),
              labels: { pageInfo: { hasNextPage: false }, nodes: [] },
              ...(omitAllChildren ? {} : { allChildren: { nodes: [] } }),
              children: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          };
        case "TrackerAssign":
          expect(variables).toEqual({
            id: "uuid-4",
            input: { assigneeId: ME.id },
          });
          state = { ...state, assignee: ME };
          return { issueUpdate: { success: true } };
        case "TrackerIssueId":
          return { issue: { id: "uuid-4", team: { id: "t-1", key: "ENG" } } };
        case "TrackerStates":
          return {
            team: {
              states: {
                pageInfo: { hasNextPage: false },
                nodes: Object.entries(STATE_IDS).map(([name, id]) => ({
                  id,
                  name,
                  type: "unstarted",
                })),
              },
            },
          };
        case "TrackerUpdate":
          state = {
            stateName: "In Progress",
            assignee: race ? DANA : state.assignee,
          };
          return { issueUpdate: { success: true } };
        default:
          throw new Error(`unexpected ${op}`);
      }
    };
    return {
      t: linearTracker({ team: "ENG", states: STATES, transport }),
      calls,
      now: () => state,
    };
  }

  it("claims a todo issue assigned to nobody", async () => {
    const w = world("Todo", null);
    expect((await claimIssue(w.t, "ENG-4")).outcome).toBe("claimed");
    expect(
      w.calls.filter((op) => op === "TrackerAssign" || op === "TrackerUpdate"),
    ).toEqual(["TrackerAssign", "TrackerUpdate"]);
    expect(w.now()).toEqual({ stateName: "In Progress", assignee: ME });
  });

  it("refuses an issue in progress or assigned to another user", async () => {
    expect(
      (await claimIssue(world("In Progress", null).t, "ENG-4")).outcome,
    ).toBe("refused");
    const taken = world("Todo", DANA);
    expect(await claimIssue(taken.t, "ENG-4")).toMatchObject({
      outcome: "refused",
      why: "assigned",
    });
    expect(taken.calls).not.toContain("TrackerAssign");
  });

  it("stands down when another user took the issue before the re-read", async () => {
    expect(await claimIssue(world("Todo", ME, true).t, "ENG-4")).toMatchObject({
      outcome: "stood_down",
    });
  });

  it("rejects a fresh response that omits child-presence data before writing", async () => {
    const w = world("Todo", null, false, true);
    await expect(claimIssue(w.t, "ENG-4")).rejects.toThrow(
      "pool issue ENG-4.allChildren: expected an object",
    );
    expect(w.calls).not.toContain("TrackerAssign");
    expect(w.calls).not.toContain("TrackerUpdate");
  });
});

describe("Jira adapter: the claim's reads and write", () => {
  it("names the credential's account, the assignee, and assigns by account id", async () => {
    const { t, calls } = jira(
      routes({
        "GET myself": FACTORY,
        "GET issue/ENG-1": issue({ key: "ENG-1", assignee: MEMBER }),
        "PUT issue/ENG-1/assignee": null,
      }),
    );
    expect(await t.viewer()).toEqual({
      id: FACTORY.accountId,
      name: FACTORY.displayName,
    });
    expect(await t.assignees("ENG-1")).toEqual([
      { id: MEMBER.accountId, name: MEMBER.displayName },
    ]);
    await t.assign("ENG-1", { id: FACTORY.accountId, name: "x" });
    expect(calls.at(-1)?.body).toEqual({ accountId: FACTORY.accountId });
  });

  it("reads an unassigned issue as nobody's", async () => {
    const { t } = jira(routes({ "GET issue/ENG-2": issue({ key: "ENG-2" }) }));
    expect(await t.assignees("ENG-2")).toEqual([]);
  });
});

describe("each adapter: the user an identity names", () => {
  it("GitHub names a login's user, and refuses a login with none", async () => {
    const { t, calls } = gitHub((call) =>
      call.variables.login === "factory-bot"
        ? { user: { id: "U_factory", login: "factory-bot" } }
        : { user: null },
    );
    expect(await t.user("factory-bot")).toEqual({
      id: "U_factory",
      name: "factory-bot",
    });
    expect(calls.map((c) => c.op)).toEqual(["TrackerUser"]);
    await expect(t.user("nobody-here")).rejects.toThrow(
      'GitHub has no user "nobody-here"',
    );
  });

  it("Linear names the one user an email or a display name matches, and refuses none or two", async () => {
    const users: Record<string, Array<{ id: string; name: string }>> = {
      "factory@example.com": [{ id: "u-f", name: "Factory" }],
      twin: [
        { id: "u-1", name: "Twin" },
        { id: "u-2", name: "Twin" },
      ],
    };
    const transport: LinearTransport = async (query, variables) => {
      expect(query).toContain("query TrackerUsers");
      return { users: { nodes: users[String(variables.who)] ?? [] } };
    };
    const t = linearTracker({ team: "ENG", states: STATES, transport });
    expect(await t.user("factory@example.com")).toEqual({
      id: "u-f",
      name: "Factory",
    });
    await expect(t.user("twin")).rejects.toThrow("more than one Linear user");
    await expect(t.user("ghost")).rejects.toThrow("names no Linear user");
  });

  it("Jira names the account an id confirms", async () => {
    const { t } = jira(routes({ "GET user": FACTORY }));
    expect(await t.user(FACTORY.accountId)).toEqual({
      id: FACTORY.accountId,
      name: FACTORY.accountId,
    });
  });
});
