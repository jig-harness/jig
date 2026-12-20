// Scope: what a follow-up's snapshot holds of a long issue, and what becomes of
// an answer that says nothing usable.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FollowupTarget, readMerge } from "./followup.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-followup-read-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REPO = "example-owner/sample";
const MERGE = "a".repeat(40);
const AT = "2026-12-16T10:00:00Z";

/** The owner's gh, which answers from the pages it is given. */
async function read(count: number, mergedAt = AT) {
  const comments = Array.from({ length: count }, (_, at) => ({
    user: { login: "somebody" },
    body: `Comment ${at + 1}`,
    created_at: AT,
  }));
  const answers: Record<string, unknown> = {
    "pulls/41": {
      merged: true,
      merge_commit_sha: MERGE,
      merged_at: mergedAt,
      title: "The sample",
      body: "Why.",
      head: { ref: "jig/issue-12-1", sha: MERGE },
      base: { sha: MERGE },
    },
    "issues/12": {
      number: 12,
      state: "open",
      title: "Sample issue",
      body: "Say more.",
      comments: count,
      repository_url: `https://api.github.com/repos/${REPO}`,
      labels: [],
    },
  };
  for (let page = 1; page <= 4; page += 1)
    answers[`issues/12/comments?per_page=49&page=${page}`] = comments.slice(
      (page - 1) * 49,
      page * 49,
    );
  const gh = join(scratch, "gh");
  writeFileSync(join(scratch, "answers.json"), JSON.stringify(answers));
  writeFileSync(
    gh,
    `#!${process.execPath}
const answers = await Bun.file(${JSON.stringify(join(scratch, "answers.json"))}).json();
const path = process.argv.at(-1).replace("repos/${REPO}/", "");
console.log(JSON.stringify(answers[path] ?? []));
`,
    { mode: 0o700 },
  );
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
  } as unknown as FollowupTarget;
  const limits = { signal: AbortSignal.timeout(20_000), timeoutMs: 20_000 };
  return await readMerge({ gh, state: scratch }, REPO, target, limits);
}

test("the snapshot of a long issue holds its latest comments", async () => {
  const { tracker } = await read(100);
  const said = tracker?.comments?.map(({ body }) => body);
  expect(said).toHaveLength(49);
  expect(said?.[0]).toBe("Comment 52");
  expect(said?.at(-1)).toBe("Comment 100");
});

test("an answer without the time of the merge is a failure of the read", async () => {
  await expect(read(0, "soon")).rejects.toThrow("is damaged");
});
