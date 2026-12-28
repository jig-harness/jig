// Scope: the local Git registry keeps the registry port's contract, and what
// only Git can get wrong in it: replacement objects, a shallow repository,
// revision syntax, and a ref that cannot be read.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRANCH,
  delegate,
  FORK,
  LOCATION,
  manualClock,
  REPO,
  refused,
  START_MS,
  service,
} from "../../../core/source-bindings/__tests__/fixtures.ts";
import { gitRefStoreContract } from "../../../core/source-bindings/__tests__/ref-store-contract.ts";
import {
  type GitRefStore,
  RegistryOperationError,
  TransientRegistryError,
} from "../../../core/source-bindings/git-ref-store.ts";
import { isRefusal } from "../../../core/source-bindings/refusals.ts";
import { createSourceBindings } from "../../../core/source-bindings/service.ts";
import { generateCheckpointKeyPair } from "../../../core/source-bindings/signing.ts";
import { LocalGitRefStore } from "../local-git-ref-store.ts";

const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

/** Runs git with no inherited configuration and returns its trimmed output; throws when it fails. */
function git(args: string[], stdin?: string): string {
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
    stdin: stdin === undefined ? undefined : Buffer.from(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} exited ${result.exitCode}: ${result.stderr.toString()}${result.stdout.toString()}`,
    );
  return result.stdout.toString().trim();
}

/**
 * A test-only protected view of a local Git store. The local adapter itself
 * reports no protection; this lets the port contract and the service tests
 * exercise the Git operations without claiming the local adapter is protected.
 */
function protectedStore(store: LocalGitRefStore): GitRefStore {
  return delegate(store, {
    protection: async () => ({
      nonFastForwardBlocked: true,
      deletionBlocked: true,
    }),
  });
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
    await service(protectedStore(new LocalGitRefStore(dir))).activate(REPO, {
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
  store: options.protected
    ? protectedStore(new LocalGitRefStore(emptyRegistry(true)))
    : new LocalGitRefStore(emptyRegistry(false)),
  location: LOCATION,
  nowMs: manualClock().nowMs,
}));

describe("local Git registry", () => {
  test("reports no protection even where receive.* is set, because a local writer bypasses it", async () => {
    const dir = emptyRegistry(true);
    expect(await new LocalGitRefStore(dir).protection(BRANCH)).toEqual({
      nonFastForwardBlocked: false,
      deletionBlocked: false,
    });
    expect(await service(new LocalGitRefStore(dir)).verify(REPO)).toMatchObject(
      refused("registry-unprotected"),
    );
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
    expect(
      await service(protectedStore(new LocalGitRefStore(dir))).verify(REPO),
    ).toMatchObject({ mode: "managed", pinnedInstanceId: "hub-a" });
  });

  test("a shallow registry cannot prove its history", async () => {
    const { dir, head } = await managedRegistry();
    writeFileSync(join(dir, "shallow"), `${head}\n`);
    expect(
      await service(protectedStore(new LocalGitRefStore(dir))).verify(REPO),
    ).toMatchObject(refused("shallow"));
  });

  test("a location branch in revision syntax is refused, never read as an older commit", async () => {
    const { dir } = await managedRegistry();
    expect(
      await service(protectedStore(new LocalGitRefStore(dir)), manualClock(), {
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

  test("listFiles and isAncestor enforce first-parent linear history and reject invalid OIDs", async () => {
    const dir = await startedRegistry();
    const store = new LocalGitRefStore(dir);
    const root = (await store.readRef(BRANCH)) as string;
    const child = await store.writeCommit({
      parent: root,
      files: { "repos/1001.json": "{}\n" },
      message: "child",
      timeMs: START_MS + 1_000,
    });
    const grandchild = await store.writeCommit({
      parent: child,
      files: { "repos/2002.json": "{}\n" },
      message: "grandchild",
      timeMs: START_MS + 2_000,
    });
    expect(await store.listFiles(grandchild)).toEqual([
      "README.md",
      "repos/1001.json",
      "repos/2002.json",
    ]);
    expect(await store.isAncestor(root, root)).toBe(true);
    expect(await store.isAncestor(root, grandchild)).toBe(true);
    expect(await store.isAncestor(grandchild, root)).toBe(false);
    // An absent/pruned OID is not an ancestor (false, not an error).
    expect(await store.isAncestor("0".repeat(40), grandchild)).toBe(false);

    // A merge commit whose second parent is `side` is NOT a valid first-parent ancestor.
    const side = await store.writeCommit({
      parent: root,
      files: { "repos/side.json": "{}\n" },
      message: "side",
      timeMs: START_MS + 1_500,
    });
    const merge = git([
      "--git-dir",
      dir,
      "commit-tree",
      `${child}^{tree}`,
      "-p",
      child,
      "-p",
      side,
      "-m",
      "merge",
    ]);
    expect(await store.isAncestor(side, merge)).toBe(false);
    expect(await store.isAncestor(child, merge)).toBe(false);

    // Flag or revision-syntax inputs are rejected before git runs.
    await expect(store.listFiles("--all")).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(store.isAncestor("HEAD~1", grandchild)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(store.readCommit("--all")).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(store.readCommit("HEAD~1")).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(store.readFile("--all", "README.md")).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(store.readFile("HEAD~1", "README.md")).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    // A tree OID is not a commit and must be rejected by readFile and listFiles.
    const treeOid = git([
      "--git-dir",
      dir,
      "rev-parse",
      `${grandchild}^{tree}`,
    ]);
    await expect(store.readFile(treeOid, "README.md")).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(store.listFiles(treeOid)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(
      store.writeCommit({
        parent: "--all",
        files: { "README.md": "x\n" },
        message: "bad parent",
        timeMs: START_MS,
      }),
    ).rejects.toBeInstanceOf(RegistryOperationError);
    await expect(store.updateRef(BRANCH, "--all", root)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    await expect(
      store.updateRef(BRANCH, grandchild, "HEAD~1"),
    ).rejects.toBeInstanceOf(RegistryOperationError);
  });

  test("listFiles rejects symlinks at root subject paths and under repos/", async () => {
    const dir = await startedRegistry();
    const store = new LocalGitRefStore(dir);
    const root = (await store.readRef(BRANCH)) as string;
    const targetBlob = git(
      ["--git-dir", dir, "hash-object", "-w", "--stdin"],
      "../README.md",
    );

    const commitTree = (entries: string): string => {
      const tree = git(["--git-dir", dir, "mktree"], entries);
      return git([
        "--git-dir",
        dir,
        "commit-tree",
        tree,
        "-p",
        root,
        "-m",
        "symlink tree",
      ]);
    };

    // Symlink at exact path `repos`.
    const rootSymlinkCommit = commitTree(`120000 blob ${targetBlob}\trepos\n`);
    await expect(store.listFiles(rootSymlinkCommit)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );

    // Symlink inside `repos/` directory at `repos/1001.json`.
    const reposSubtree = git(
      ["--git-dir", dir, "mktree"],
      `120000 blob ${targetBlob}\t1001.json\n`,
    );
    const nestedSymlinkCommit = commitTree(
      `040000 tree ${reposSubtree}\trepos\n`,
    );
    await expect(store.listFiles(nestedSymlinkCommit)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
  });

  test("isAncestor traverses linear chains accurately even with skewed commit timestamps", async () => {
    const dir = await startedRegistry();
    const store = new LocalGitRefStore(dir);
    const root = (await store.readRef(BRANCH)) as string;
    const mid = await store.writeCommit({
      parent: root,
      files: { "repos/1001.json": "{}\n" },
      message: "skewed back",
      timeMs: START_MS - 500_000,
    });
    const tip = await store.writeCommit({
      parent: mid,
      files: { "repos/2002.json": "{}\n" },
      message: "older than its emitted parent mid",
      timeMs: START_MS - 1_000_000,
    });
    const tip2 = await store.writeCommit({
      parent: tip,
      files: { "repos/3003.json": "{}\n" },
      message: "newer than tip but older than mid",
      timeMs: START_MS - 750_000,
    });
    expect(await store.isAncestor(root, tip2)).toBe(true);
    expect(await store.isAncestor(mid, tip2)).toBe(true);
    expect(await store.isAncestor(tip, tip2)).toBe(true);
    expect(await store.isAncestor(tip2, root)).toBe(false);
  });

  test("ancestry over a history of 50,000 commits is proven well within a verification's deadline", async () => {
    const dir = await startedRegistry();
    const commits = Array.from(
      { length: 50_000 },
      (_, i) =>
        `commit refs/heads/long\ncommitter a <a@example.invalid> ${1_700_000_000 + i} +0000\ndata 0\n`,
    );
    git(["--git-dir", dir, "fast-import", "--quiet"], commits.join(""));
    const oid = (revision: string) =>
      git(["--git-dir", dir, "rev-parse", revision]);
    const [root, tip] = [oid("long~49999"), oid("long")];
    const store = new LocalGitRefStore(dir);
    const started = performance.now();
    expect(await store.isAncestor(root, tip)).toBe(true);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("a call's stop ends it and a pre-aborted call sends nothing", async () => {
    const dir = await startedRegistry();
    const stop = new AbortController();
    stop.abort();
    await expect(
      new LocalGitRefStore(dir).readRef(BRANCH, { signal: stop.signal }),
    ).rejects.toBeInstanceOf(TransientRegistryError);
  });

  test("a git command that never ends is stopped and fails as an outage", async () => {
    const dir = await startedRegistry();
    rmSync(join(dir, "config"));
    // Git reads its configuration first, and nobody ever writes to this one.
    const made = Bun.spawnSync(["mkfifo", join(dir, "config")]);
    if (made.exitCode !== 0) throw new Error(made.stderr.toString());
    await expect(
      new LocalGitRefStore(dir, { timeoutMs: 50 }).readRef(BRANCH),
    ).rejects.toBeInstanceOf(TransientRegistryError);
  });

  test("signed checkpoints verify, accept changes, refuse forgeries, and detect rewrites in a real bare Git repo", async () => {
    const dir = await startedRegistry();
    const store = new LocalGitRefStore(dir);
    const exposed = protectedStore(store);
    const clock = manualClock(START_MS);
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const bindings = createSourceBindings({
      store: exposed,
      location: LOCATION,
      nowMs: clock.nowMs,
      checkpointKeys: [trusted.publicKey],
    });
    const earlyReader = createSourceBindings({
      store: exposed,
      location: LOCATION,
      nowMs: clock.nowMs,
      checkpointKeys: [trusted.publicKey],
    });

    expect(
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject({ mode: "managed", authorityGeneration: 1 });
    // Separate reader remembers the head strictly before cp1.atCommit so later verify exercises LocalGitRefStore.isAncestor.
    expect(await earlyReader.verify(REPO)).toMatchObject({ mode: "managed" });
    expect(
      await bindings.activate(FORK, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject({ mode: "managed", authorityGeneration: 1 });
    const cp1Target = (await store.readRef(BRANCH)) as string;

    clock.advance(5_000);
    const cp1 = await bindings.checkpoint({ signer: trusted.signer });
    expect(cp1).toMatchObject({
      sequence: 1,
      atCommit: cp1Target,
      commitHeight: 3,
      subjectCount: 2,
      keyId: "owner-k1",
    });

    // Mutate after cp1 and write cp2 so sequence >= 2 progression and cross-checkpoint ancestry both run on bare Git.
    clock.advance(5_000);
    expect(
      await bindings.transfer(REPO, {
        fromInstanceId: "hub-a",
        toInstanceId: "hub-b",
        expectedGeneration: 1,
        drained: true,
        unresolvedSends: 0,
      }),
    ).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
      authorityGeneration: 2,
    });
    clock.advance(5_000);
    const cp2 = await bindings.checkpoint({ signer: trusted.signer });
    expect(cp2).toMatchObject({
      sequence: 2,
      commitHeight: 5,
      subjectCount: 2,
      keyId: "owner-k1",
    });

    // earlyReader remembered the pre-cp1 head and must prove ancestry via LocalGitRefStore.isAncestor across cp1 and cp2.
    expect(await earlyReader.verify(REPO)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
      authorityGeneration: 2,
    });

    // A fresh reader without the trusted key refuses the checkpointed registry.
    expect(await service(exposed, clock).verify(REPO)).toMatchObject(
      refused("checkpoint-untrusted"),
    );

    // A forged/untrusted-key checkpoint appended to the bare branch is refused by a reader trusting only trusted.publicKey.
    const rogue = await generateCheckpointKeyPair("rogue-k1");
    const rogueWriter = createSourceBindings({
      store: exposed,
      location: LOCATION,
      nowMs: clock.nowMs,
      checkpointKeys: [trusted.publicKey, rogue.publicKey],
    });
    clock.advance(5_000);
    expect(
      isRefusal(await rogueWriter.checkpoint({ signer: rogue.signer })),
    ).toBe(false);
    expect(await bindings.verify(REPO)).toMatchObject(
      refused("checkpoint-untrusted"),
    );

    // Force-rewriting the bare ref to an alternate checkpointed fork is caught by the reader that remembered the prior head.
    const root = git(["--git-dir", dir, "rev-list", "--max-parents=0", BRANCH]);
    const cleanAlt = await store.writeCommit({
      parent: root,
      files: { "README.md": "Source bindings.\n" },
      message: "clean alt",
      timeMs: START_MS + 25_000,
    });
    git(["--git-dir", dir, "update-ref", `refs/heads/${BRANCH}`, cleanAlt]);
    const altBuilder = createSourceBindings({
      store: exposed,
      location: LOCATION,
      nowMs: clock.nowMs,
      checkpointKeys: [trusted.publicKey],
    });
    clock.advance(5_000);
    expect(
      isRefusal(await altBuilder.checkpoint({ signer: trusted.signer })),
    ).toBe(false);
    expect(await bindings.verify(REPO)).toMatchObject(
      refused("history-rewritten"),
    );
  });
});
