// Scope: the read-only `bind-source check` preview compares the pickup label
// exactly, as the Linear reader and the Hub's pickup do.
import { expect, test } from "bun:test";
import type { LinearCheckIssue } from "../bind-source-client.ts";
import { liveCandidateIssueIds } from "../bind-source-preview.ts";

const TEAM = "team-1";
const issue = (labels: readonly string[]): LinearCheckIssue => ({
  id: "issue-1",
  identifier: "ENG-1",
  title: "Ready issue",
  priority: null,
  trashed: false,
  team: { id: TEAM, key: "ENG", name: "Engineering", archivedAt: null },
  state: { id: "state-1", name: "Todo", type: "unstarted" },
  assignee: null,
  labels,
  labelsTruncated: false,
  blockers: [],
  blockersTruncated: false,
});

test("a Linear pickup label in another case is no candidate, as the Hub never offers it", () => {
  const rules = {
    checkedTeamIds: new Set([TEAM]),
    pickupLabel: "ready-for-hub",
  };
  expect(liveCandidateIssueIds([issue(["ready-for-hub"])], rules)).toEqual([
    "issue-1",
  ]);
  expect(liveCandidateIssueIds([issue(["Ready-For-Hub"])], rules)).toEqual([]);
});
