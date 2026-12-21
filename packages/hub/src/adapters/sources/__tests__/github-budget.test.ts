import { expect, test } from "bun:test";
import { createGithubBudget, githubShares } from "../github-budget.ts";

test("a busy repository cannot spend the quiet repository's share or the reserve", () => {
  expect(githubShares(12, ["11", "12"])).toEqual({
    reserve: 3,
    probes: 1,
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

test("admission accounts for GraphQL points already in flight", () => {
  const budget = createGithubBudget(() => now);
  budget.observe(
    "graphql",
    new Headers({
      "x-ratelimit-limit": "100",
      "x-ratelimit-remaining": "30",
      "x-ratelimit-reset": String(reset / 1000),
    }),
  );
  expect(budget.wait("graphql", false, 11)).toBe(reset);
  expect(budget.wait("graphql", false, 9)).toBeUndefined();
  const finish = budget.begin("graphql", 9);
  expect(budget.wait("graphql", false, 9)).toBe(now + 1000);
  expect(budget.wait("graphql", true, 9)).toBeUndefined();
  finish();
  expect(budget.wait("graphql", false, 9)).toBeUndefined();
});
