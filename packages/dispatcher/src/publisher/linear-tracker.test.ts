// Scope: what the follow-up of a Linear issue reads of its merge on GitHub.
import { expect, test } from "bun:test";
import { followupTrackerFor } from "./linear-tracker.ts";
import type { PublisherSettings, tokenUse } from "./settings.ts";

test("a Linear follow-up knows how many commits its pull request had", async () => {
  const mergeSha = "a".repeat(40);
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        merged: true,
        merge_commit_sha: mergeSha,
        merged_at: "2026-12-20T00:00:00Z",
        body: "",
        commits: 3,
        head: { ref: "jig/issue-item-1" },
        base: { ref: "main" },
      }),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const settings = {
    forge: { api: origin, git: origin },
    linear: {
      org: {
        tokenFile: "/nonexistent",
        endpoint: origin,
        teams: { team: { repository: "sample/widgets" } },
      },
    },
  } as unknown as PublisherSettings;
  const token = (() => "sample-token") as ReturnType<typeof tokenUse.of>;
  const { tracker } = followupTrackerFor(
    settings,
    "sample/widgets",
    "issue:org:team:item",
    token,
  );
  // Without it, the files of the merge stay unknown and the owner is asked.
  expect(await tracker.merge(41, mergeSha)).toMatchObject({
    issue: "item",
    baseBranch: "main",
    commits: 3,
  });
});
