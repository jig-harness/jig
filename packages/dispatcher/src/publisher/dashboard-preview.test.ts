import { expect, test } from "bun:test";
import { previewOf } from "./dashboard-preview.ts";

test("the approved digest binds the complete review, including the exact title and body", () => {
  const draft = {
    commit: "a".repeat(40),
    title: "Handle retries",
    body: "Wait before retrying",
    files: [
      ".github/workflows/test.yml",
      "src/hooks/check.ts",
      "src/retry.ts",
    ].map((path) => ({ path, change: "M" })),
  };
  const config =
    "pull_requests: { merge: { protected_paths: ['src/retry.ts'] } }";
  const first = previewOf(draft, config, "+sleep(ms)");
  expect(first?.protectedFiles).toEqual(draft.files.map(({ path }) => path));
  expect(first?.digest).not.toEqual(
    previewOf({ ...draft, body: "Push immediately" }, config, "+sleep(ms)")
      ?.digest,
  );
  expect(first?.digest).not.toEqual(
    previewOf(draft, config, "+push()")?.digest,
  );
  expect(previewOf(draft, undefined, "a".repeat(24_577))?.diff).toBeUndefined();
  expect(
    previewOf({ ...draft, files: Array(51).fill(draft.files[0]) }, config, ""),
  ).toBeUndefined();
  expect(previewOf(draft, "pull_requests: [", "")?.protectedFiles).toEqual(
    draft.files.map(({ path }) => path),
  );
  for (const cut of [{ title: "Fix \ud83d" }, { body: "Fix \ud83d" }])
    expect(previewOf({ ...draft, ...cut }, config, "")).toBeUndefined();
});

test("a reply-only round binds replies and its pull request comparison", () => {
  const content = {
    commit: "a".repeat(40),
    title: "Review round",
    body: "",
    files: [],
  };
  const reply = {
    threadId: "PRRT_sample",
    threadRevision: 1,
    body: "Answered.",
    resolve: false,
  };
  const round = {
    prNumber: 41,
    headSha: content.commit,
    baseSha: "b".repeat(40),
    baseBranch: "release",
    replies: [reply],
  };
  const review = (input: typeof round) =>
    previewOf(content, undefined, undefined, input);
  expect(review(round)?.round).toEqual(round);
  expect(
    review({
      ...round,
      replies: [
        {
          ...reply,
          body: `${"x".repeat(16_384)}\n\n<!-- jig:reply ${"1".repeat(32)} -->`,
        },
      ],
    })?.round,
  ).toBeDefined();
  expect(review(round)?.digest).not.toEqual(
    review({ ...round, baseSha: "c".repeat(40) })?.digest,
  );
  expect(review(round)?.digest).not.toEqual(
    review({ ...round, replies: [{ ...reply, body: "Changed." }] })?.digest,
  );
});
