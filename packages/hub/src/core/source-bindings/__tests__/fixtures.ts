// Scope: shared test support for the source-binding tests: subjects, a hand
// moved clock, a seeded in-memory registry, record text, a store decorator
// and a race gate that holds every contender's compare-and-swap until all of
// them have verified the same head.
import { expect } from "bun:test";
import type { GitRefStore } from "../git-ref-store.ts";
import { MemoryGitRefStore } from "../memory-git-ref-store.ts";
import { type ModeRecord, serializeModeRecord } from "../mode-record.ts";
import type { RegistryLocation } from "../registry-location.ts";
import { createSourceBindings, type SourceBindings } from "../service.ts";
import {
  registryPath,
  type RepositorySubject,
  type TrackerSubject,
} from "../subjects.ts";

export const BRANCH = "main";
export const START_MS = 1_700_000_000_000;

/** The registry of the namespace `owner-1`, which operator configuration also names for tracker instance `tracker-1`. */
export const LOCATION: RegistryLocation = {
  forgeId: "forge-1",
  owner: "example-owner",
  ownerId: "owner-1",
  repository: ".jig-hub-authority",
  branch: BRANCH,
  trackerInstanceIds: ["tracker-1"],
  provenance: "operator-config",
};

/** The registry of another namespace on the same forge, `owner-2`. */
export const OTHER_LOCATION: RegistryLocation = {
  forgeId: "forge-1",
  owner: "other-owner",
  ownerId: "owner-2",
  repository: ".jig-hub-authority",
  branch: BRANCH,
  trackerInstanceIds: [],
  provenance: "forge-convention",
};

export const REPO: RepositorySubject = {
  kind: "repository",
  forgeId: "forge-1",
  ownerId: "owner-1",
  repoId: "1001",
};
export const FORK: RepositorySubject = {
  kind: "repository",
  forgeId: "forge-1",
  ownerId: "owner-1",
  repoId: "2002",
};
/** A fork in the other namespace: only `OTHER_LOCATION`'s registry can prove it. */
export const FOREIGN_FORK: RepositorySubject = {
  kind: "repository",
  forgeId: "forge-1",
  ownerId: "owner-2",
  repoId: "3003",
};
export const TRACKER: TrackerSubject = {
  kind: "tracker",
  trackerInstanceId: "tracker-1",
  trackerNamespace: "namespace-7",
};

export const REPO_PATH = "repos/1001.json";

export interface ManualClock {
  nowMs: () => number;
  advance: (ms: number) => void;
}

/** A clock that moves only when the test moves it. */
export function manualClock(start = START_MS): ManualClock {
  let now = start;
  return {
    nowMs: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

/** One commit on the registry branch through the port, as an owner's tool would write it. */
export async function append(
  store: GitRefStore,
  files: Record<string, string>,
  timeMs = START_MS,
): Promise<string> {
  const head = await store.readRef(BRANCH);
  const commit = await store.writeCommit({
    parent: head,
    files,
    message: "owner edit",
    timeMs,
  });
  const outcome = await store.updateRef(BRANCH, commit, head);
  if (outcome !== "updated") throw new Error(`append lost a race: ${outcome}`);
  return commit;
}

/** A protected in-memory registry whose branch holds one commit with `files`. */
export async function seededStore(
  files: Record<string, string> = { "README.md": "Source bindings.\n" },
): Promise<MemoryGitRefStore> {
  const store = new MemoryGitRefStore();
  await append(store, files);
  return store;
}

/** The explicit unmanaged record a tracker namespace needs before it can be activated. */
export function unmanagedRecordText(
  overrides: Partial<ModeRecord> = {},
): string {
  return recordText({
    mode: "unmanaged",
    pinnedInstanceId: null,
    authorityGeneration: 0,
    ...overrides,
  });
}

/** A protected in-memory registry whose root commit holds `TRACKER`'s explicit unmanaged record. */
export async function seededTrackerStore(): Promise<MemoryGitRefStore> {
  return seededStore({
    "README.md": "Source bindings.\n",
    [await registryPath(TRACKER)]: unmanagedRecordText(),
  });
}

/** A record's canonical text: managed by `hub-a` at generation 1 unless overridden. */
export function recordText(overrides: Partial<ModeRecord> = {}): string {
  return serializeModeRecord({
    schemaVersion: 1,
    mode: "managed",
    pinnedInstanceId: "hub-a",
    authorityGeneration: 1,
    updatedAtMs: START_MS,
    priorDigest: null,
    ...overrides,
  });
}

/** The service over `store` at `location` (the `owner-1` registry by default). */
export function service(
  store: GitRefStore,
  clock: ManualClock = manualClock(),
  location: RegistryLocation = LOCATION,
): SourceBindings {
  return createSourceBindings({ store, location, nowMs: clock.nowMs });
}

/** A store that forwards to `store`, with some methods replaced. */
export function delegate(
  store: GitRefStore,
  overrides: Partial<GitRefStore> = {},
): GitRefStore {
  return {
    protection: (branch, bounds) => store.protection(branch, bounds),
    readRef: (branch, bounds) => store.readRef(branch, bounds),
    readCommit: (oid, bounds) => store.readCommit(oid, bounds),
    readFile: (oid, path, bounds) => store.readFile(oid, path, bounds),
    listFiles: (oid, bounds) => store.listFiles(oid, bounds),
    isAncestor: (ancestor, descendant, bounds) =>
      store.isAncestor(ancestor, descendant, bounds),
    repositoryTransferred: (subject, bounds) =>
      store.repositoryTransferred(subject, bounds),
    writeCommit: (input, bounds) => store.writeCommit(input, bounds),
    updateRef: (branch, next, expected, bounds) =>
      store.updateRef(branch, next, expected, bounds),
    ...overrides,
  };
}

/**
 * A store whose first `count` compare-and-swaps wait until all `count` have
 * arrived, so every contender verified the same head before any of them
 * wrote; later calls pass straight through.
 */
export function racing(store: GitRefStore, count: number): GitRefStore {
  let waiting = count;
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  return delegate(store, {
    async updateRef(branch, next, expected, bounds) {
      if (waiting > 0) {
        waiting -= 1;
        if (waiting === 0) release();
        await gate;
      }
      return store.updateRef(branch, next, expected, bounds);
    },
  });
}

/** The refusal a test expects: its status and code, and a reason that names `reason`. */
export function refused(reason: string, status: 403 | 409 = 403) {
  return {
    status,
    code: status === 403 ? "authority-unverified" : "stale-generation",
    reason: expect.stringContaining(reason),
  };
}
