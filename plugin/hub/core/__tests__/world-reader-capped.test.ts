/**
 * hub: a pull request read that passes the per-target fact cap keeps the
 * pull request's header in the same write as its `pullReadIncomplete`
 * reason, so every fact the dispatcher's merged listing reads of a merge
 * (link, title, head branch and commit, creation and merge times, merge
 * commit, labels and description) is confirmed by the read that recorded
 * the hold, and nothing past the header is written.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import type { UnitContext } from "../unit.ts";
import { PULL_READ_INCOMPLETE } from "../world-operations.ts";
import { worldReader } from "../world-reader.ts";
import { pullDetailsAnswer } from "./fake-ports.ts";

const now = 1_800_000_000_000;
const at = new Date(now - 60_000).toISOString();
const mergedAt = new Date(now - 30_000).toISOString();
const head = "a".repeat(40);
const context: UnitContext = {
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: now + 30_000,
};
const repository = "owner/project";

/** PR #7, merged, with labels and a description. */
const merged = {
  number: 7,
  updated_at: mergedAt,
  created_at: at,
  merged_at: mergedAt,
  merged: true,
  merge_commit_sha: "b".repeat(40),
  title: "Work",
  body: "Closes #3",
  state: "closed",
  draft: false,
  html_url: `https://github.com/${repository}/pull/7`,
  user: { login: "maintainer" },
  base: { ref: "main", sha: "c".repeat(40) },
  head: { sha: head, ref: "feature/7", repo: { full_name: repository } },
  labels: [{ name: "drive" }, { name: "area:dispatch" }],
};

/** More check runs on its head than one target's facts hold. */
const checks = Array.from({ length: 520 }, (_, index) => ({
  id: index + 1,
  name: `check-${index}`,
  status: "completed",
  conclusion: "success",
  head_sha: head,
  completed_at: at,
  details_url: `https://ci.example/${index + 1}`,
  check_suite: { id: 1 },
}));

test("a merged pull request past the fact cap keeps every fact the merged listing reads beside its hold, and nothing past its header", async () => {
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          if (request.path === "/graphql") return pullDetailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = merged;
          if (request.path.includes("/labels?")) body = merged.labels;
          if (request.path.includes("/check-runs?"))
            body = { check_runs: checks };
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  const answer = await reader.read(context, {
    partition: `repo:${repository}`,
    target: "pull:7",
    kind: "pull",
    active: false,
  });
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  expect(answer.value.writes).toHaveLength(1);
  const [write] = answer.value.writes;
  const facts = new Map(write?.facts.map((one) => [one.fact, one.value]));
  expect(facts.get(PULL_READ_INCOMPLETE)).toBe(
    "the hub's pull request read exceeded its fact cap",
  );
  expect(Object.fromEntries(facts)).toMatchObject({
    url: merged.html_url,
    title: "Work",
    headRef: "feature/7",
    head,
    created: at,
    merged: true,
    mergedAt,
    mergeCommit: "b".repeat(40),
    labels: ["area:dispatch", "drive"],
    body: "Closes #3",
  });
  // One write carries the header and the hold, so one read confirms both.
  expect([...facts.keys()].some((name) => name.startsWith("check:"))).toBe(
    false,
  );
  expect(write?.replaces).toBeUndefined();
  expect(write?.open).toMatchObject({ value: false });
});
