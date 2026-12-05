import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { HEAD_SHA, SLUG, world } from "./fixtures.ts";

const journal = resolve(import.meta.dir, "../lib/merge-journal.ts");
const log = resolve(import.meta.dir, "../lib/log.ts");
const comments = resolve(import.meta.dir, "../lib/tick-comments.ts");

test("an older unanswered merge does not starve a later lost success response", async () => {
  const w = world();
  try {
    writeFileSync(
      join(w.dir, "delegated-merge-outcomes.json"),
      JSON.stringify({
        110: {
          state: "closed",
          merged: true,
          head: { sha: HEAD_SHA },
          merged_by: { login: "review-merger[bot]" },
        },
      }),
    );
    const entry = join(w.dir, "merge-journal.ts");
    writeFileSync(
      entry,
      `
import { previouslyAttempted, recordMergeIntent, settleMergeJournal } from ${JSON.stringify(journal)};
import { rowsFor } from ${JSON.stringify(log)};
import { tickComments } from ${JSON.stringify(comments)};
const repo = ${JSON.stringify(SLUG)};
const head = ${JSON.stringify(HEAD_SHA)};
const admitted = { head, className: "routine", method: "squash", checks: ["gates"],
  certificate: { head, at: "2026-12-01T10:00:00Z" } };
const listed = () => tickComments({ list: async () => ({ ok: true, value: [
  { user: { login: "dispatcher" }, body: "<!-- jig-delegated-merge:" + head + " -->" },
] }) });
if (process.argv[2] === "seed") {
  for (let pr = 100; pr <= 110; pr++)
    if (recordMergeIntent(repo, pr, "review-merger[bot]", admitted, null) === null)
      process.exit(1);
} else {
  await settleMergeJournal(repo, { comments: listed(), login: "dispatcher",
    bound: { deadline: Date.now() + 30_000, signal: AbortSignal.timeout(30_000) },
    unread: (_pr, reason) => console.error(reason) });
  const rows = rowsFor(repo, "PR #110");
  if (!rows.ok) process.exit(1);
  console.log(JSON.stringify({
    previouslyAttempted: previouslyAttempted(repo, 110, head),
    events: rows.value.map(row => row.event),
  }));
}
`,
    );
    expectSpawnExit(await w.dispatch(["seed"], entry), 0);
    for (let n = 0; n < 2; n++) expectSpawnExit(await w.dispatch([], entry), 0);
    const last = await w.dispatch([], entry);
    expectSpawnExit(last, 0);
    expect(JSON.parse(last.stdout)).toEqual({
      previouslyAttempted: true,
      events: [
        "delegated merge intent",
        "delegated merge merged",
        "delegated merge audited",
      ],
    });
  } finally {
    w.close();
  }
}, 30_000);
