/**
 * What binds `tracker.ts claim` to its policy snapshot: the remote the
 * snapshot is fetched from, and the working tree's tracker settings, which
 * must agree with it.
 */
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { claimTrackerBinding } from "../../../../packages/harness/src/skills/do-item/lib/claim-policy.ts";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import { cli, forge, routed } from "./claim-cli.ts";

describe("tracker.ts claim and its policy snapshot", () => {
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

  it("refuses, writing nothing, when no default branch can be read", async () => {
    const out = await cli([], [], undefined, { committed: null });
    expectSpawnExit(out, 3);
    expect(out.stderr).toContain("names no default branch");
    expect(out.writes).toEqual([]);
  });

  describe("the issue repository", () => {
    const tracker = (repository: string) =>
      `issue_tracker:\n  adapter: github\n${repository}`;
    const named = (name: string) =>
      tracker(`  github:\n    repository: ${name}\n`);

    it("refuses one the working tree names and the snapshot does not", async () => {
      for (const committedConfig of [named("acme/other"), tracker("")]) {
        const seen: string[] = [];
        const out = await cli([], [], undefined, { committedConfig, seen });
        expectSpawnExit(out, 3);
        expect(out.stderr).toContain("issue_tracker.github.repository");
        expect(out.writes).toEqual([]);
        expect(seen).toEqual([]);
      }
    });

    it("accepts the snapshot's in another letter case, or the policy remote's when it names none", async () => {
      for (const extra of [
        { committedConfig: named("Acme/App") },
        { committedConfig: tracker(""), bases: { next: "" } },
      ]) {
        const out = await cli([], [], undefined, extra);
        expectSpawnExit(out, 0);
        expect(JSON.parse(out.stdout).outcome).toBe("claimed");
      }
    });

    it("refuses a key that names another repository's issue, before contacting the tracker", async () => {
      for (const issueKey of [
        "acme/other#5",
        "https://github.com/acme/other/issues/5",
      ]) {
        const seen: string[] = [];
        const out = await cli([], [], undefined, { issueKey, seen });
        expectSpawnExit(out, 3);
        expect(out.stderr).toContain(
          "acme/other#5 is not an issue of acme/app",
        );
        expect(out.writes).toEqual([]);
        expect(seen).toEqual([]);
      }
    });

    it("claims its own issue by a qualified key under the canonical one", async () => {
      const out = await cli([], [], undefined, { issueKey: "Acme/App#5" });
      expectSpawnExit(out, 0);
      expect(JSON.parse(out.stdout)).toMatchObject({
        issue: "#5",
        outcome: "claimed",
      });
    });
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

  describe("where the default branch routes the item to a base", () => {
    it("refuses where a rewrite fetches the base from another repository than the remote's address names", async () => {
      const out = await cli(["program"], [], undefined, {
        committed: routed,
        bases: { next: "" },
        rewritten: true,
        env: forge(["pull_request"]),
      });
      expectSpawnExit(out, 3);
      expect(out.stderr).toContain("does not name a GitHub repository");
      expect(out.writes).toEqual([]);
    });

    it("refuses a working tree whose priority labels hide the label a base rule matches", async () => {
      const config =
        "issue_tracker:\n  adapter: github\n  facets:\n    type: { store: label }\n    size: { store: label }\n";
      for (const labels of [
        "    priority: { store: label }\n  github:\n    repository: acme/app\n    priority_labels: { urgent: program, medium: p2 }\n",
        "    priority: { store: label, labels: { urgent: program, medium: p2 } }\n  github:\n    repository: acme/app\n",
      ]) {
        const seen: string[] = [];
        const out = await cli(["program"], [], undefined, {
          committed: routed,
          bases: { next: "" },
          env: forge(["pull_request"]),
          workingConfig: config + labels,
          seen,
        });
        expectSpawnExit(out, 3);
        expect(out.stderr).toContain("issue_tracker.github.priority_labels");
        expect(out.writes).toEqual([]);
        // Refused before those settings filter the labels the rules read.
        expect(seen).toEqual([]);
      }
    });
  });
});

describe("claimTrackerBinding", () => {
  const bind = (committed: object, working: object) =>
    claimTrackerBinding(
      {
        ref: "origin/main",
        commit: "a".repeat(40),
        config: { issue_tracker: committed },
        stale: false,
      },
      parseTrackerConfig({ issue_tracker: working }),
      "acme/app",
    );
  const jira = { adapter: "jira", team: "ENG" };

  it.each([
    ["adapter", { adapter: "linear", team: "ENG" }],
    ["team", { ...jira, team: "OPS" }],
    ["states", { ...jira, states: { todo: "Ready" } }],
    ["jira.site", { ...jira, jira: { site: "https://a.atlassian.net" } }],
    [
      "jira.api_base",
      { ...jira, jira: { api_base: "https://api.atlassian.com/ex/jira/a-1" } },
    ],
    ["jira.field_labels", { ...jira, jira: { field_labels: { Team: "t" } } }],
    [
      "jira.link_types",
      {
        ...jira,
        jira: { link_types: { blocks: "Relates", related: "Blocks" } },
      },
    ],
    ["labels.epic", { ...jira, labels: { epic: "umbrella" } }],
    ["labels.epic_types", { ...jira, labels: { epic_types: ["Epic"] } }],
  ])("refuses a working tree whose %s differs", (field, working) => {
    expect(bind(jira, jira).ok).toBe(true);
    expect(bind(working, working).ok).toBe(true);
    const out = bind(jira, working);
    expect(!out.ok && out.failure.reason).toBe(
      `issue_tracker.${field} differs from origin/main, which supplies the claim policy`,
    );
  });

  it("reads the epic label from its legacy field on both sides", () => {
    const review = { taxonomy: { epic_label: "umbrella" } };
    const committed = (extra: object) =>
      claimTrackerBinding(
        {
          ref: "origin/main",
          commit: "a".repeat(40),
          config: { issue_tracker: jira, ...extra },
          stale: false,
        },
        parseTrackerConfig({ issue_tracker: jira, review }),
        null,
      ).ok;
    expect(committed({ review })).toBe(true);
    expect(committed({})).toBe(false);
  });
});
