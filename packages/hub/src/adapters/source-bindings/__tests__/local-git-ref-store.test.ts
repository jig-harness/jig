// Scope: the local Git registry keeps the registry port's contract, and what
// only Git can get wrong in it: replacement objects, a shallow repository,
// revision syntax, and a ref that cannot be read.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRANCH,
  LOCATION,
  manualClock,
  REPO,
  refused,
  START_MS,
  service,
} from "../../../core/source-bindings/__tests__/fixtures.ts";
import { gitRefStoreContract } from "../../../core/source-bindings/__tests__/ref-store-contract.ts";
import { RegistryOperationError } from "../../../core/source-bindings/git-ref-store.ts";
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
  const dir = await startedRegistry();
  const root = git(["--git-dir", dir, "rev-parse", BRANCH]);
  expect(
    await service(new LocalGitRefStore(dir)).activate(REPO, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    }),
  ).toMatchObject({ mode: "managed" });
  return { dir, head: git(["--git-dir", dir, "rev-parse", BRANCH]), root };
}

/** A bare registry repository with no commits, protected when asked. */
function emptyRegistry(protect: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-source-bindings-"));
  created.push(dir);
  git(["init", "--bare", "--quiet", dir]);
  if (protect)
    for (const key of ["receive.denyNonFastForwards", "receive.denyDeletes"])
      git(["--git-dir", dir, "config", key, "true"]);
  return dir;
}

/** A protected registry with one commit on `main`. */
async function startedRegistry(): Promise<string> {
  const dir = emptyRegistry(true);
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

gitRefStoreContract("the local Git registry", async (options) => ({
  store: new LocalGitRefStore(emptyRegistry(options.protected)),
  location: LOCATION,
  nowMs: manualClock().nowMs,
}));

describe("local Git registry", () => {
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
    const dir = await startedRegistry();
    writeFileSync(join(dir, "refs", "heads", BRANCH), "not an object ID\n");
    await expect(
      new LocalGitRefStore(dir).readRef(BRANCH),
    ).rejects.toBeInstanceOf(RegistryOperationError);
    expect(await new LocalGitRefStore(dir).readRef("missing")).toBeNull();
  });
});
