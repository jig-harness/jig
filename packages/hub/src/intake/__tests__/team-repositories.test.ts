// Scope: which repository an issue of a team goes to by its labels, and why an
// issue goes to none.
import { expect, test } from "bun:test";
import {
  mappedRepositories,
  routeIssue,
  routeRefusalText,
} from "../team-repositories.ts";

const FIRST = "1001";
const SECOND = "1002";
const byLabel = { "repo:first": FIRST, "repo:second": SECOND };
const both = new Set([FIRST, SECOND]);

test("one repository takes every issue of its team, whatever its labels are", () => {
  for (const labels of [null, [], ["repo:second"]])
    expect(routeIssue(FIRST, labels, new Set())).toEqual({
      repositoryId: FIRST,
    });
  expect(mappedRepositories(FIRST)).toEqual([FIRST]);
  expect(mappedRepositories(undefined)).toEqual([]);
});

test("a label chooses its repository, and no other label does", () => {
  const mapping = { byLabel };
  expect(routeIssue(mapping, ["bug", "repo:second"], both)).toEqual({
    repositoryId: SECOND,
  });
  expect(routeIssue(mapping, ["repo:first"], both)).toEqual({
    repositoryId: FIRST,
  });
  // Labels are compared exactly, and a name from an object's prototype is none.
  for (const label of ["Repo:second", "repo:second ", "constructor"])
    expect(routeIssue(mapping, [label], both).refusal).toBe(
      "repository-unlabelled",
    );
});

test("an issue without a label goes to the default, or waits where there is none", () => {
  expect(routeIssue({ default: SECOND, byLabel }, ["bug"], both)).toEqual({
    repositoryId: SECOND,
  });
  expect(routeIssue({ byLabel }, ["bug"], both)).toEqual({
    repositoryId: FIRST,
    refusal: "repository-unlabelled",
  });
});

test("labels for two repositories are refused, and two for one are not", () => {
  const mapping = { default: FIRST, byLabel: { ...byLabel, web: SECOND } };
  expect(routeIssue(mapping, ["repo:second", "web"], both)).toEqual({
    repositoryId: SECOND,
  });
  expect(routeIssue(mapping, ["repo:first", "web"], both)).toEqual({
    repositoryId: FIRST,
    refusal: "several-repositories",
  });
});

test("labels that were not all read choose nothing, not even the default", () => {
  expect(routeIssue({ default: FIRST, byLabel }, null, both).refusal).toBe(
    "labels-unread",
  );
});

test("a repository that nobody confirmed is refused, and the issue shows in one that is", () => {
  const mapping = { default: FIRST, byLabel };
  expect(routeIssue(mapping, ["repo:second"], new Set([FIRST]))).toEqual({
    repositoryId: FIRST,
    refusal: "repository-unconfirmed",
  });
  expect(routeIssue(mapping, [], new Set([SECOND]))).toEqual({
    repositoryId: SECOND,
    refusal: "repository-unconfirmed",
  });
  expect(
    routeIssue(mapping, ["repo:first", "repo:second"], new Set([SECOND])),
  ).toEqual({ repositoryId: SECOND, refusal: "several-repositories" });
});

test("the reason that a person reads names the refusal", () => {
  expect(routeRefusalText("repository-unconfirmed")).toBe(
    "Not offered (repository-unconfirmed): nobody confirmed the repository that its label names for its team. A person confirms it with bind-source.",
  );
});
