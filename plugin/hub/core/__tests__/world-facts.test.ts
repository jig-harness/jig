/**
 * The facts the hub keeps of a pull request beside its state, for the
 * dispatcher's and drive passes' readers: its link and update time, a
 * mergeability GitHub is still computing when the pull request itself was
 * read, with its merge state and the head and base it was computed for,
 * each check run's link, suite, app, title and times, each review's
 * commit, time and text, each status's link and description, each
 * comment's link; and the update time, which moves with whatever else
 * changed, naming no kind of its own.
 */
import { expect, test } from "bun:test";
import { movedKinds } from "../change-kinds.ts";
import {
  checkFact,
  commentFact,
  pullWrite,
  reviewFact,
  statusFact,
} from "../world-facts.ts";

const at = "2026-11-30T10:00:00Z";
const pull = {
  number: 7,
  updated_at: at,
  html_url: "https://github.com/owner/project/pull/7",
  title: "Work",
  state: "open",
  mergeable: null,
  head: { sha: "a".repeat(40) },
  labels: [],
};

const facts = (write: ReturnType<typeof pullWrite>) =>
  Object.fromEntries((write?.facts ?? []).map((f) => [f.fact, f.value]));

test("a pull request keeps its link and update time, and a null mergeability only from its own read", () => {
  const read = facts(pullWrite("pull:7", pull, true));
  expect(read).toMatchObject({ url: pull.html_url, updatedAt: at });
  expect(read).toHaveProperty("mergeable", null);
  // The head the mergeability was read for, which a later push leaves behind.
  expect(read).toHaveProperty("mergeableHead", "a".repeat(40));
  expect(facts(pullWrite("pull:7", pull))).not.toHaveProperty("mergeable");
  expect(
    facts(pullWrite("pull:7", { ...pull, mergeable: false })),
  ).toHaveProperty("mergeable", false);
});

test("a check run keeps its link and suite, a status and a comment their links", () => {
  expect(
    checkFact({
      id: 9,
      name: "ci",
      status: "completed",
      conclusion: "success",
      head_sha: "a".repeat(40),
      completed_at: at,
      details_url: "https://ci.example/9",
      check_suite: { id: 3 },
    })?.value,
  ).toMatchObject({ url: "https://ci.example/9", suite: "3" });
  expect(
    statusFact({
      context: "lint",
      state: "success",
      sha: "a".repeat(40),
      updated_at: at,
      target_url: "https://lint.example/7",
    })?.value,
  ).toMatchObject({ url: "https://lint.example/7" });
  expect(
    commentFact({
      id: 5,
      body: "hi",
      user: { login: "someone" },
      updated_at: at,
      html_url: "https://github.com/owner/project/pull/7#issuecomment-5",
    })?.value,
  ).toMatchObject({
    url: "https://github.com/owner/project/pull/7#issuecomment-5",
  });
});

test("a mergeability keeps its merge state and the head and base it was computed for, from one document", () => {
  const read = facts(
    pullWrite(
      "pull:7",
      {
        ...pull,
        mergeable: true,
        mergeable_state: "blocked",
        base: { sha: "c".repeat(40), ref: "develop" },
      },
      true,
    ),
  );
  expect(read).toMatchObject({
    mergeable: true,
    mergeStateStatus: "blocked",
    mergeableHead: "a".repeat(40),
    mergeableBase: "c".repeat(40),
  });
  // A document that names no merge state keeps none, not an earlier one.
  expect(facts(pullWrite("pull:7", pull, true))).toHaveProperty(
    "mergeStateStatus",
    null,
  );
  // A delivery that carries no mergeability moves none of them.
  const delivered = facts(
    pullWrite("pull:7", { ...pull, mergeable_state: "unknown" }),
  );
  expect(delivered).not.toHaveProperty("mergeStateStatus");
  expect(delivered).not.toHaveProperty("mergeableBase");
});

test("a check run keeps what a drive pass judges its reviewer by, a review its commit, time and text, a status its description", () => {
  expect(
    checkFact({
      id: 9,
      name: "AI review",
      status: "completed",
      conclusion: "neutral",
      head_sha: "a".repeat(40),
      started_at: "2026-11-30T09:55:00Z",
      completed_at: at,
      details_url: "https://ci.example/9",
      check_suite: { id: 3 },
      app: { slug: "example-review" },
      output: { title: "Review completed" },
    })?.value,
  ).toEqual({
    name: "AI review",
    status: "completed",
    conclusion: "neutral",
    head: "a".repeat(40),
    url: "https://ci.example/9",
    suite: "3",
    app: "example-review",
    title: "Review completed",
    summary: null,
    summaryGaveUp: false,
    startedAt: "2026-11-30T09:55:00Z",
    completedAt: at,
  });
  // A summary past the bound is cut, and its gave-up wording is read before the cut.
  const gaveUp = checkFact({
    id: 10,
    name: "AI review",
    status: "completed",
    conclusion: "neutral",
    head_sha: "a".repeat(40),
    completed_at: at,
    app: { slug: "example-review" },
    output: {
      title: "Review failed",
      summary: `${"x".repeat(3000)} It will not retry automatically.`,
    },
  })?.value as { summary?: string; summaryGaveUp?: boolean } | undefined;
  expect(gaveUp?.summary?.length).toBe(2000);
  expect(gaveUp?.summaryGaveUp).toBe(true);
  expect(
    reviewFact({
      id: 4,
      state: "COMMENTED",
      user: { login: "reviewer[bot]" },
      commit_id: "b".repeat(40),
      submitted_at: at,
      body: "Actionable comments posted: 1",
    })?.value,
  ).toEqual({
    state: "commented",
    author: "reviewer[bot]",
    commit: "b".repeat(40),
    submittedAt: at,
    body: "Actionable comments posted: 1",
  });
  expect(
    statusFact({
      context: "ci/build",
      state: "error",
      sha: "a".repeat(40),
      updated_at: at,
      target_url: null,
      description: "The build of this commit was aborted",
    })?.value,
  ).toEqual({
    state: "error",
    head: "a".repeat(40),
    url: null,
    description: "The build of this commit was aborted",
  });
});

test("an update time alone names no kind; beside another fact, that fact's kind", () => {
  expect(movedKinds(["updatedAt"])).toEqual([]);
  expect(movedKinds(["updatedAt", "comment:5"])).toEqual(["comments"]);
});

test("a review keeps the commit it was left on, or null when the forge names none", () => {
  const review = {
    id: 9,
    state: "APPROVED",
    user: { login: "bot" },
    submitted_at: at,
    commit_id: "b".repeat(40),
  };
  expect(reviewFact(review)?.value).toEqual({
    state: "approved",
    author: "bot",
    commit: "b".repeat(40),
    submittedAt: at,
    body: null,
  });
  expect(reviewFact({ ...review, commit_id: undefined })?.value).toEqual({
    state: "approved",
    author: "bot",
    commit: null,
    submittedAt: at,
    body: null,
  });
});
