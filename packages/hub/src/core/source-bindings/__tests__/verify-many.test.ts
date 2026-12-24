import { describe, expect, test } from "bun:test";
import { MemoryGitRefStore } from "../memory-git-ref-store.ts";
import {
  append,
  BRANCH,
  delegate,
  FORK,
  REPO,
  REPO_PATH,
  recordText,
  refused,
  seededStore,
  service,
} from "./fixtures.ts";
import type { RepositorySubject } from "../subjects.ts";

const FORK_PATH = `repos/${FORK.repoId}.json`;
const THIRD: RepositorySubject = { ...REPO, repoId: "4004" };
const THIRD_PATH = `repos/${THIRD.repoId}.json`;
const UNMANAGED = recordText({
  mode: "unmanaged",
  pinnedInstanceId: null,
  authorityGeneration: 0,
});

async function seededSubjects(): Promise<MemoryGitRefStore> {
  return seededStore({
    "README.md": "Source bindings.\n",
    [REPO_PATH]: recordText(),
    [FORK_PATH]: UNMANAGED,
    [THIRD_PATH]: recordText({
      authorityGeneration: 3,
      pinnedInstanceId: "hub-b",
    }),
  });
}

describe("verifying several subjects in one call", () => {
  test("reads protection, head and checkpoint once and verifies each subject concurrently, keeping input order", async () => {
    const store = await seededSubjects();
    const paths = new Set([REPO_PATH, FORK_PATH, THIRD_PATH]);
    let protectionReads = 0;
    let headReads = 0;
    let active = 0;
    let mostActive = 0;
    const observed = delegate(store, {
      protection(branch, bounds) {
        protectionReads += 1;
        return store.protection(branch, bounds);
      },
      readRef(branch, bounds) {
        headReads += 1;
        return store.readRef(branch, bounds);
      },
      async readFile(oid, path, bounds) {
        if (!paths.has(path)) return store.readFile(oid, path, bounds);
        active += 1;
        mostActive = Math.max(mostActive, active);
        try {
          await Promise.resolve();
          return await store.readFile(oid, path, bounds);
        } finally {
          active -= 1;
        }
      },
    });

    const results = await service(observed).verifyMany([THIRD, REPO, FORK]);

    expect(results).toMatchObject([
      {
        mode: "managed",
        subject: { repoId: "4004" },
        pinnedInstanceId: "hub-b",
        authorityGeneration: 3,
      },
      {
        mode: "managed",
        subject: { repoId: "1001" },
        pinnedInstanceId: "hub-a",
        authorityGeneration: 1,
      },
      {
        mode: "unmanaged",
        subject: { repoId: "2002" },
        proof: "explicit-record",
        authorityGeneration: 0,
      },
    ]);
    expect(protectionReads).toBe(1);
    expect(headReads).toBe(1);
    expect(mostActive).toBe(3);
  });

  test("each subject keeps its own refusal while the others verify, and a duplicate subject is read once", async () => {
    const store = await seededSubjects();
    store.deny(FORK_PATH);
    let forkReads = 0;
    const counted = delegate(store, {
      readFile(oid, path, bounds) {
        if (path === FORK_PATH) forkReads += 1;
        return store.readFile(oid, path, bounds);
      },
    });

    const results = await service(counted).verifyMany([
      REPO,
      FORK,
      REPO,
      THIRD,
    ]);

    expect(results).toMatchObject([
      { mode: "managed", pinnedInstanceId: "hub-a" },
      refused("registry-denied"),
      { mode: "managed", pinnedInstanceId: "hub-a" },
      { mode: "managed", pinnedInstanceId: "hub-b" },
    ]);
    expect(forkReads).toBe(1);
  });

  test("a registry-level refusal answers every in-scope subject, while an invalid or outside one keeps its own", async () => {
    const store = await seededSubjects();
    store.setProtection(BRANCH, { deletionBlocked: false });
    const results = await service(store).verifyMany([
      REPO,
      { ...REPO, repoId: "../1001" },
      { ...REPO, ownerId: "owner-2" },
      THIRD,
    ]);
    expect(results).toMatchObject([
      refused("registry-unprotected"),
      refused("invalid-subject"),
      refused("outside-registry"),
      refused("registry-unprotected"),
    ]);

    const missing = await service(new MemoryGitRefStore()).verifyMany([
      REPO,
      THIRD,
    ]);
    expect(missing).toMatchObject([
      refused("registry-branch-missing"),
      refused("registry-branch-missing"),
    ]);

    let reads = 0;
    const counted = delegate(store, {
      protection(branch, bounds) {
        reads += 1;
        return store.protection(branch, bounds);
      },
      readRef(branch, bounds) {
        reads += 1;
        return store.readRef(branch, bounds);
      },
    });
    expect(
      await service(counted).verifyMany([{ ...REPO, repoId: "../1001" }]),
    ).toMatchObject([refused("invalid-subject")]);
    expect(reads).toBe(0);
  });

  test("records the verified head for later continuity checks, and refuses when stopped", async () => {
    const store = await seededStore();
    const root = (await store.readRef(BRANCH)) as string;
    await append(store, {
      [REPO_PATH]: recordText(),
      [FORK_PATH]: UNMANAGED,
    });
    const bindings = service(store);
    expect(await bindings.verifyMany([REPO, FORK])).toMatchObject([
      { mode: "managed" },
      { mode: "unmanaged" },
    ]);
    store.forceRewrite(BRANCH, root);
    expect(await bindings.verify(REPO)).toMatchObject(
      refused("history-rewritten"),
    );

    const stopped = new AbortController();
    stopped.abort();
    expect(
      await service(await seededSubjects()).verifyMany(
        [REPO, FORK],
        stopped.signal,
      ),
    ).toMatchObject([refused("stopped"), refused("stopped")]);
  });

  test("an empty list answers nothing and reads nothing", async () => {
    const store = await seededSubjects();
    let reads = 0;
    const counted = delegate(store, {
      protection(branch, bounds) {
        reads += 1;
        return store.protection(branch, bounds);
      },
      readRef(branch, bounds) {
        reads += 1;
        return store.readRef(branch, bounds);
      },
    });
    expect(await service(counted).verifyMany([])).toEqual([]);
    expect(reads).toBe(0);
  });
});
