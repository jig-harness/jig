import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import type { VerifiedBinding } from "../../../core/source-bindings/binding.ts";
import {
  BRANCH,
  manualClock,
  REPO,
  racing,
  START_MS,
  service,
} from "../../../core/source-bindings/__tests__/fixtures.ts";
import { isRefusal } from "../../../core/source-bindings/refusals.ts";
import { LocalGitRefStore } from "../local-git-ref-store.ts";

const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

/** Runs git with no inherited configuration; throws with its output when it fails. */
function git(args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.toString()}${result.stdout.toString()}`,
    );
}

/** A bare registry repository with one commit on `main`, protected when asked. */
async function bareRegistry(protect: boolean): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "jig-source-bindings-"));
  created.push(dir);
  git(["init", "--bare", "--quiet", dir]);
  if (protect)
    for (const key of ["receive.denyNonFastForwards", "receive.denyDeletes"])
      git(["--git-dir", dir, "config", key, "true"]);
  const store = new LocalGitRefStore(dir);
  const root = await store.writeCommit({
    parent: null,
    files: { "README.md": "Source bindings.\n" },
    message: "Start the registry",
    timeMs: START_MS,
  });
  expect(await store.updateRef(BRANCH, root, null)).toBe("updated");
  return dir;
}

describe("local Git registry", () => {
  test("an unconfigured repository reports no protection, and activation refuses", async () => {
    const store = new LocalGitRefStore(await bareRegistry(false));
    expect(await store.protection(BRANCH)).toEqual({
      nonFastForwardBlocked: false,
      deletionBlocked: false,
    });
    expect(
      await service(store).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject({
      status: 403,
      reason: expect.stringContaining("registry-unprotected"),
    });
  });

  test("update-ref is a compare-and-swap, and absent files and branches read as null", async () => {
    const dir = await bareRegistry(true);
    const store = new LocalGitRefStore(dir);
    expect(await store.protection(BRANCH)).toEqual({
      nonFastForwardBlocked: true,
      deletionBlocked: true,
    });
    const head = (await store.readRef(BRANCH)) as string;
    expect(await store.readRef("missing")).toBeNull();
    expect(await store.readFile(head, "repos/1001.json")).toBeNull();
    expect(await store.readFile(head, "README.md")).toBe("Source bindings.\n");
    const child = await store.writeCommit({
      parent: head,
      files: { "repos/1001.json": "{}\n" },
      message: "Add a record",
      timeMs: START_MS + 1_000,
    });
    expect(await store.readCommit(child)).toEqual({ parents: [head] });
    expect(await store.updateRef(BRANCH, child, null)).toBe("conflict");
    expect(await store.updateRef(BRANCH, child, head)).toBe("updated");
    expect(await store.updateRef(BRANCH, head, head)).toBe("conflict");
    expect(await store.readFile(child, "README.md")).toBe("Source bindings.\n");
  });

  test("two concurrent first activations race real compare-and-swaps: exactly one winner, the loser observes it", async () => {
    const dir = await bareRegistry(true);
    const clock = manualClock();
    // Both contenders verify absence before either runs `git update-ref`.
    const gated = racing(new LocalGitRefStore(dir), 2);
    const results = await Promise.all(
      ["hub-a", "hub-b"].map((instanceId) =>
        service(gated, clock).activate(REPO, {
          instanceId,
          unresolvedSends: 0,
        }),
      ),
    );
    const winners = results.filter(
      (result): result is VerifiedBinding => !isRefusal(result),
    );
    expect(winners).toHaveLength(1);
    const winner = winners[0];
    if (winner?.mode !== "managed")
      throw new Error("the winner is not managed");
    expect(results.filter(isRefusal)).toEqual([
      expect.objectContaining({
        status: 409,
        code: "stale-generation",
        reason: expect.stringContaining("lost-activation"),
        observed: expect.objectContaining({
          pinnedInstanceId: winner.pinnedInstanceId,
          authorityGeneration: 1,
        }),
      }),
    ]);
    expect(await service(new LocalGitRefStore(dir)).verify(REPO)).toMatchObject(
      { mode: "managed", pinnedInstanceId: winner.pinnedInstanceId },
    );
  });
});
