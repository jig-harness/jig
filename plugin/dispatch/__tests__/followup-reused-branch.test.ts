import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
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

it.each([true, false])(
  "reuses a recurring branch's workspace only when it contains the later merged head (%s)",
  async (containsHead) => {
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
      { ...mergedPr(9, branch, "2026-10-31T12:00:00Z"), headRefOid: head },
    ]);
    w.setComments(9, []);
    machineFile(w, [account(w, "a", "a@example.com")], {}, ["followup"], {
      followup_since: "2026-10-31T00:00:00Z",
    });

    const receipt = await applyTick(w, false);
    const launch = receipt.repos[0]?.launches[0];
    expect(launch).toMatchObject({ target: "PR #9", outcome: "launched" });
    const checkout = readRecord(String(launch?.record), dispatchState(w))
      ?.workspace?.path;
    expect(checkout).toBeDefined();
    expect(checkout === path).toBe(containsHead);
    expect(orcaCalls(w, "worktree", "create")).toHaveLength(
      containsHead ? 0 : 1,
    );
    git(w, checkout as string, "merge-base", "--is-ancestor", head, "HEAD");
    if (!containsHead) expect(git(w, path, "rev-parse", "HEAD")).toBe(old);
  },
);
