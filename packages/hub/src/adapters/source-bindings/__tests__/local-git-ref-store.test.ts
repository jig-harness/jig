import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import type { VerifiedBinding } from "../../../core/source-bindings/binding.ts";
import {
  BRANCH,
  LOCATION,
  manualClock,
  REPO,
  racing,
  refused,
  START_MS,
  service,
} from "../../../core/source-bindings/__tests__/fixtures.ts";
import { RegistryOperationError } from "../../../core/source-bindings/git-ref-store.ts";
import { isRefusal } from "../../../core/source-bindings/refusals.ts";
import { LocalGitRefStore } from "../local-git-ref-store.ts";

const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

/** Runs git with no inherited configuration and returns its trimmed output; throws when it fails. */
function git(args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: devNull,
      GIT_AUTHOR_NAME: "Registry owner",
      GIT_AUTHOR_EMAIL: "owner@example.invalid",
      GIT_COMMITTER_NAME: "Registry owner",
      GIT_COMMITTER_EMAIL: "owner@example.invalid",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.toString()}${result.stdout.toString()}`,
    );
  return result.stdout.toString().trim();
}

/** A protected registry where `REPO` is managed by `hub-a`, with its head and its root commit. */
async function managedRegistry(): Promise<{
  dir: string;
  head: string;
  root: string;
}> {
  const dir = await bareRegistry(true);
  const root = git(["--git-dir", dir, "rev-parse", BRANCH]);
  expect(
    await service(new LocalGitRefStore(dir)).activate(REPO, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    }),
  ).toMatchObject({ mode: "managed" });
  return { dir, head: git(["--git-dir", dir, "rev-parse", BRANCH]), root };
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

  test("a replacement object cannot stand in for the protected head", async () => {
    const { dir, head, root } = await managedRegistry();
    // A parentless commit with the tree from before the record existed.
    const forged = git([
      "--git-dir",
      dir,
      "commit-tree",
      `${root}^{tree}`,
      "-m",
      "forged",
    ]);
    git(["--git-dir", dir, "replace", head, forged]);
    expect(await service(new LocalGitRefStore(dir)).verify(REPO)).toMatchObject(
      { mode: "managed", pinnedInstanceId: "hub-a" },
    );
  });

  test("a shallow registry cannot prove its history", async () => {
    const { dir, head } = await managedRegistry();
    writeFileSync(join(dir, "shallow"), `${head}\n`);
    expect(await service(new LocalGitRefStore(dir)).verify(REPO)).toMatchObject(
      refused("shallow"),
    );
  });

  test("a location branch in revision syntax is refused, never read as an older commit", async () => {
    const { dir } = await managedRegistry();
    expect(
      await service(new LocalGitRefStore(dir), manualClock(), {
        ...LOCATION,
        branch: `${BRANCH}~1`,
      }).verify(REPO),
    ).toMatchObject(refused("registry-location-invalid"));
  });

  test("a branch git cannot read is an error, never an absent branch", async () => {
    const dir = await bareRegistry(true);
    writeFileSync(join(dir, "refs", "heads", BRANCH), "not an object ID\n");
    await expect(
      new LocalGitRefStore(dir).readRef(BRANCH),
    ).rejects.toBeInstanceOf(RegistryOperationError);
    expect(await new LocalGitRefStore(dir).readRef("missing")).toBeNull();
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
