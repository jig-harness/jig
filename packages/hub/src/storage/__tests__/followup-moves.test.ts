// Scope: the states that the follow-up of a merge may move its issue to, and
// the Hub's managed-branch authorization of GitHub label removals on close.
import { expect, test } from "bun:test";
import { githubCloseLabelsFrom } from "../../../../../plugin/shared/tracker/github/parking.ts";
import { ok } from "../../core/outcome.ts";
import { readBase } from "../../intake/github-base.ts";
import { unread } from "../../intake/read.ts";
import {
  githubCloseLabelsFor,
  type IssueSource,
} from "../../program/issue-offers.ts";
import { mayMoveTo, mayPark } from "../followup.ts";

test("a generic GitHub state transition can only close the issue", () => {
  expect(mayMoveTo("github.com", "closed")).toBe(true);
  for (const state of ["", "open", "reopened", "state:ops-pending", "hold"])
    expect(mayMoveTo("github.com", state)).toBe(false);
});

test("closing on GitHub can remove only the workflow state labels the Hub read", () => {
  const authorized = ["Backlog", "state:in-progress", "state:in-review"];
  expect(mayMoveTo("github.com", "closed", authorized, authorized)).toBe(true);
  expect(
    mayMoveTo(
      "github.com",
      "closed",
      ["state:in-review", "Backlog", "state:in-progress"],
      authorized,
    ),
  ).toBe(true);
  expect(mayMoveTo("github.com", "closed", [], authorized)).toBe(true);
  for (const candidate of [
    ["state:in-progress"],
    [...authorized, "jig:hold"],
    [...authorized, "ci:hold"],
    [...authorized, "arbitrary"],
    ["Backlog", "state:in-progress", "state:in-progress"],
    ["Backlog", "STATE:IN-PROGRESS", "state:in-review"],
  ])
    expect(mayMoveTo("github.com", "closed", candidate, authorized)).toBe(
      false,
    );
  expect(mayMoveTo("github.com", "closed", authorized, undefined)).toBe(false);
  expect(mayMoveTo("github.com", "closed", authorized, [])).toBe(false);
  expect(mayMoveTo("github.com", "open", authorized, authorized)).toBe(false);
  expect(mayMoveTo("org", "Done", authorized, authorized)).toBe(false);
  expect(mayMoveTo("org", "Done", [], undefined)).toBe(true);
});

test("a Linear issue moves to any state its team names", () => {
  expect(mayMoveTo("org", "Ops Pending")).toBe(true);
  expect(mayMoveTo("org", "Open")).toBe(true);
  expect(mayMoveTo("org", "")).toBe(false);
});

test("parking on GitHub can change only the workflow labels the Hub read", () => {
  const policy = {
    targetState: "state:ops-pending",
    removeLabels: ["state:review", "state:started"],
  };
  expect(mayPark("github.com", policy, policy)).toBe(true);
  for (const candidate of [
    { ...policy, targetState: "blocked" },
    { ...policy, removeLabels: ["state:review"] },
    { ...policy, removeLabels: ["state:review", "hold"] },
    { ...policy, removeLabels: ["state:review", "state:review"] },
  ])
    expect(mayPark("github.com", candidate, policy)).toBe(false);
  expect(mayPark("github.com", policy, undefined)).toBe(false);
  expect(mayPark("organization", policy, undefined)).toBe(false);
  expect(
    mayPark("organization", { ...policy, removeLabels: [] }, undefined),
  ).toBe(true);
});

test("Hub close-label policy reads the managed branch and keeps hold and pickup labels out", async () => {
  const repository = {
    repositoryId: "1001",
    ownerId: "1",
    owner: "sample",
    name: "widgets",
  };
  let yamlText: string | null = `issue_tracker:
  states:
    in_progress: "state:in-progress"
    in_review: "state:in-review"
    blocked: "jig:hold"
    triage: "ci:hold"
`;
  const readCurrentBase = async () =>
    readBase(
      {
        repository,
        rememberHoldLabels: () => undefined,
        keepPriorities: (_found, errors) => errors,
        pages: {
          startedAtMs: 1000,
          authorityGeneration: 1,
          page: async () =>
            ok({
              authorityGeneration: 1,
              data: {
                repository: {
                  defaultBranchRef: {
                    name: "main",
                    target: { oid: "a".repeat(40) },
                  },
                  priorityPolicy:
                    yamlText === null
                      ? null
                      : { isTruncated: false, text: yamlText },
                },
              },
              errors: [],
            }),
        },
      },
      (answer) =>
        (answer.data as { repository?: Record<string, unknown> })?.repository,
    );

  const issueSource = {
    repositories: [repository],
    pickupLabel: "state:in-review",
    reader: {
      base: readCurrentBase,
    },
  } as unknown as IssueSource;

  const policy = githubCloseLabelsFor(issueSource);

  // Out-of-scope host gets no authorization.
  expect(await policy("1001", ["other/repo"])).toBeUndefined();

  // Default hold labels (jig:hold, ci:hold) and pickupLabel are kept out.
  const authorized = await policy("1001", ["sample/widgets"]);
  expect(authorized).toEqual(["Backlog", "state:in-progress", "Ops Pending"]);
  expect(mayMoveTo("github.com", "closed", authorized, authorized)).toBe(true);
  for (const forbidden of [
    ["Backlog", "state:in-progress", "Ops Pending", "jig:hold"],
    ["Backlog", "state:in-progress", "Ops Pending", "ci:hold"],
    ["Backlog", "state:in-progress", "Ops Pending", "state:in-review"],
    ["Backlog", "state:in-progress", "Ops Pending", "custom-label"],
  ])
    expect(mayMoveTo("github.com", "closed", forbidden, authorized)).toBe(
      false,
    );

  // Configured ci.hold_label and dispatch prefix hold labels are also kept out.
  yamlText = `issue_tracker:
  states:
    in_progress: "state:in-progress"
    blocked: "team:hold"
    ops_pending: "ops:hold"
dispatch:
  labels:
    enabled: true
    prefix: "team:"
ci:
  hold_label: "ops:hold"
`;
  const configured = await policy("1001", ["sample/widgets"]);
  expect(configured).toEqual([
    "Triage",
    "Backlog",
    "state:in-progress",
    "In Review",
  ]);
  for (const forbidden of [
    ["Triage", "Backlog", "state:in-progress", "In Review", "team:hold"],
    ["Triage", "Backlog", "state:in-progress", "In Review", "ops:hold"],
    ["Triage", "Backlog", "state:in-progress", "In Review", "jig:hold"],
  ])
    expect(mayMoveTo("github.com", "closed", forbidden, configured)).toBe(
      false,
    );

  // Project mode authorizes no label removals.
  yamlText = `issue_tracker:
  github:
    states_from: project
    project: https://github.com/orgs/sample/projects/1
`;
  expect(await policy("1001", ["sample/widgets"])).toEqual([]);
  expect(
    mayMoveTo(
      "github.com",
      "closed",
      ["state:in-progress"],
      await policy("1001", ["sample/widgets"]),
    ),
  ).toBe(false);

  // Invalid YAML fails closed.
  yamlText = "ci: { hold_label: 123 }\n";
  expect(await policy("1001", ["sample/widgets"])).toBeUndefined();

  // Base read failure fails closed.
  const failingPolicy = githubCloseLabelsFor({
    ...issueSource,
    reader: { base: async () => unread("unreachable") },
  } as unknown as IssueSource);
  expect(await failingPolicy("1001", ["sample/widgets"])).toBeUndefined();

  // Oversized label name (> 64 chars) fails closed.
  expect(
    githubCloseLabelsFrom({
      issue_tracker: { states: { in_progress: "x".repeat(65) } },
    }),
  ).toBeUndefined();
});
