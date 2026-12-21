import { expect, test } from "bun:test";
import { createGithubBudget, githubShares } from "../github-budget.ts";

test("a busy repository cannot spend the quiet repository's share or the reserve", () => {
  expect(githubShares(10, ["11", "12"])).toEqual({
    reserve: 2,
    repositories: { "11": 4, "12": 4 },
  });
});

const now = 1_800_000_000_000;
const reset = now + 60_000;
const headers = new Headers({
  "x-ratelimit-limit": "25",
  "x-ratelimit-remaining": "5",
  "x-ratelimit-reset": String(reset / 1000),
});

test("installation REST headers protect publishing headroom without stopping claims or GraphQL", () => {
  let time = now;
  const budget = createGithubBudget(() => time);
  budget.observe("core", headers);
  expect(budget.wait("core", false)).toBe(reset);
  expect(budget.wait("core", true)).toBeUndefined();
  expect(budget.wait("graphql", false)).toBeUndefined();
  expect(createGithubBudget(() => time).wait("core", false)).toBeUndefined();
  time = reset;
  expect(budget.wait("core", false)).toBeUndefined();
});
