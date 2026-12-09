import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { forgeComment } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { manualMarker } from "../lib/followup-marker.ts";
import { readRecord } from "../lib/launches.ts";
import { mergedPr, world, type World } from "./fixtures.ts";
import { FOLLOWUP_CONFIG } from "./followup-fixtures.ts";
import { account, dispatchState, machineFile } from "./launch-fixtures.ts";
import { applyTick, orcaCalls, withOrigin } from "./pickup-fixtures.ts";

let current: World | undefined;
afterEach(() => {
  if (current === undefined) return;
  writeFileSync(join(current.dir, "claude-exit"), "");
  current.close();
  current = undefined;
});

function git(w: World, path: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", path, ...args], {
    env: w.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  return result.stdout.toString().trim();
}

it.each([
  {
    name: "reuses a checkout ahead of the merged head",
    containsHead: true,
    squash: false,
  },
  {
    name: "opens a separate checkout when the branch is stale",
    containsHead: false,
    squash: false,
  },
  {
    name: "opens at the squash commit when the branch is stale",
    containsHead: false,
    squash: true,
  },
])("$name", async ({ containsHead, squash }) => {
  const w = world();
  current = w;
  w.setConfig(FOLLOWUP_CONFIG);
  withOrigin(w);
  const branch = "generated/sync";
  const path = join(w.root, "old-workspace");
  w.setWorkspaces([{ branch, path }]);
  const old = git(w, path, "rev-parse", "HEAD");
  git(
    w,
    w.repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "New sync",
  );
  const head = git(w, w.repo, "rev-parse", "HEAD");
  let mergeOid = head;
  if (squash) {
    // A squash result does not have the source head as an ancestor.
    git(w, w.repo, "switch", "--detach", old);
    git(
      w,
      w.repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "Squashed sync",
    );
    mergeOid = git(w, w.repo, "rev-parse", "HEAD");
  }
  if (containsHead) {
    git(w, path, "merge", "--ff-only", head);
    git(
      w,
      path,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "Later work",
    );
  }
  w.setPrs("merged", [
    { ...mergedPr(8, branch, "2026-10-30T12:00:00Z"), headRefOid: old },
    {
      ...mergedPr(9, branch, "2026-10-31T12:00:00Z"),
      headRefOid: head,
      ...(squash ? { mergeCommit: { oid: mergeOid } } : {}),
    },
  ]);
  w.setComments(8, [
    forgeComment(
      80,
      manualMarker(true, {
        pr: 8,
        writer: { host: "sha256:0123456789abcdef" },
      }),
    ),
  ]);
  w.setComments(9, []);
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["followup"], {
    followup_since: "2026-10-30T00:00:00Z",
  });

  const receipt = await applyTick(w, false);
  const launch = receipt.repos[0]?.launches[0];
  expect(launch).toMatchObject({ target: "PR #9", outcome: "launched" });
  const checkout = readRecord(String(launch?.record), dispatchState(w))
    ?.workspace?.path;
  expect(checkout).toBeDefined();
  expect(checkout === path).toBe(containsHead);
  expect(orcaCalls(w, "worktree", "create")).toHaveLength(containsHead ? 0 : 1);
  git(w, checkout as string, "merge-base", "--is-ancestor", mergeOid, "HEAD");
  if (!containsHead) expect(git(w, path, "rev-parse", "HEAD")).toBe(old);
});

it.each([
  { name: "a branch-name match", linked: false },
  { name: "an explicitly linked workspace", linked: true },
])(
  "opens its own checkout past $name whose merged head the clone never fetched",
  async ({ linked }) => {
    const w = world();
    current = w;
    w.setConfig(FOLLOWUP_CONFIG);
    withOrigin(w);
    const branch = "sync-branch";
    const path = join(w.root, "old-workspace");
    w.setWorkspaces([
      linked ? { branch: "elsewhere", path, linkedPR: 9 } : { branch, path },
    ]);
    const old = git(w, path, "rev-parse", "HEAD");
    // The newer head exists only on origin: the clone never fetched it.
    const origin = join(w.root, "example-org", "example-repo.git");
    const head = git(
      w,
      origin,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit-tree",
      `${old}^{tree}`,
      "-p",
      old,
      "-m",
      "Unfetched sync",
    );
    git(w, origin, "update-ref", "refs/pull/9/head", head);
    const absent = Bun.spawnSync(
      ["git", "-C", path, "cat-file", "-e", `${head}^{commit}`],
      { env: w.env, stdout: "pipe", stderr: "pipe" },
    );
    expect(absent.exitCode).not.toBe(0);
    w.setPrs("merged", [
      { ...mergedPr(9, branch, "2026-10-31T12:00:00Z"), headRefOid: head },
    ]);
    w.setComments(9, []);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["followup"], {
      followup_since: "2026-10-30T00:00:00Z",
    });

    const receipt = await applyTick(w, false);
    const launch = receipt.repos[0]?.launches[0];
    expect(launch).toMatchObject({ target: "PR #9", outcome: "launched" });
    const checkout = readRecord(String(launch?.record), dispatchState(w))
      ?.workspace?.path;
    expect(checkout).toBeDefined();
    expect(checkout).not.toBe(path);
    expect(orcaCalls(w, "worktree", "create")).toHaveLength(1);
    git(w, checkout as string, "merge-base", "--is-ancestor", head, "HEAD");
    expect(git(w, path, "rev-parse", "HEAD")).toBe(old);
  },
);
