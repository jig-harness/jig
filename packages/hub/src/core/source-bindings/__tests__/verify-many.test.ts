import { describe, expect, test } from "bun:test";
import type { GitRefStore } from "../git-ref-store.ts";
import { MemoryGitRefStore } from "../memory-git-ref-store.ts";
import { serializeOrgDefault } from "../mode-record.ts";
import type { SourceBindings } from "../service.ts";
import { generateCheckpointKeyPair } from "../signing.ts";
import {
  CHECKPOINT_PATH,
  ORG_DEFAULT_PATH,
  registryPath,
  type RepositorySubject,
  type SourceSubject,
} from "../subjects.ts";
import { withKeys } from "./checkpoint-fixtures.ts";
import {
  append,
  BRANCH,
  delegate,
  FORK,
  manualClock,
  REPO,
  REPO_PATH,
  recordText,
  refused,
  START_MS,
  seededStore,
  service,
  TRACKER,
  unmanagedRecordText,
} from "./fixtures.ts";

const FORK_PATH = `repos/${FORK.repoId}.json`;
const THIRD: RepositorySubject = { ...REPO, repoId: "4004" };
const THIRD_PATH = `repos/${THIRD.repoId}.json`;
const UNMANAGED = recordText({
  mode: "unmanaged",
  pinnedInstanceId: null,
  authorityGeneration: 0,
});

/** `store`, counting how often each path is read. */
function countingReads(store: GitRefStore) {
  const reads = new Map<string, number>();
  const counted = delegate(store, {
    readFile(oid, path, bounds) {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return store.readFile(oid, path, bounds);
    },
  });
  return { counted, reads };
}

/** What a fresh reader answers for each subject alone. */
function oneByOne(
  subjects: readonly SourceSubject[],
  reader: () => SourceBindings,
) {
  return Promise.all(subjects.map((subject) => reader().verify(subject)));
}

const NEVER_ENROLLED = serializeOrgDefault({
  schemaVersion: 1,
  mode: "unmanaged",
  neverEnrolled: true,
  updatedAtMs: START_MS,
  priorDigest: null,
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
    const { counted, reads } = countingReads(store);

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
    expect(reads.get(REPO_PATH)).toBe(1);
  });

  test("the checkpoint and the declaration are read as often for several subjects as for one", async () => {
    const { publicKey, signer } = await generateCheckpointKeyPair("owner-k1");
    const store = await seededSubjects();
    const clock = manualClock(START_MS + 1_000);
    expect(
      await withKeys(store, [publicKey], clock).checkpoint({ signer }),
    ).toMatchObject({ sequence: 1 });
    await append(store, { "README.md": "One.\n" });
    await append(store, { "README.md": "Two.\n" });

    const single = countingReads(store);
    expect(
      await withKeys(single.counted, [publicKey], clock).verify(REPO),
    ).toMatchObject({ mode: "managed" });
    const batch = countingReads(store);
    expect(
      await withKeys(batch.counted, [publicKey], clock).verifyMany([
        REPO,
        FORK,
        THIRD,
      ]),
    ).toMatchObject([
      { mode: "managed", pinnedInstanceId: "hub-a" },
      { mode: "unmanaged" },
      { mode: "managed", pinnedInstanceId: "hub-b" },
    ]);

    for (const path of [CHECKPOINT_PATH, ORG_DEFAULT_PATH]) {
      expect(single.reads.get(path)).toBeGreaterThan(1);
      expect(batch.reads.get(path)).toBe(single.reads.get(path) as number);
    }
  });

  test("a long list is read a few histories at a time, and each answer is about its own subject", async () => {
    const subjects = Array.from({ length: 23 }, (_, index) => ({
      ...REPO,
      repoId: String(5000 + index),
    }));
    const store = await seededStore(
      Object.fromEntries(
        subjects.map(({ repoId }, index) => [
          `repos/${repoId}.json`,
          recordText({
            pinnedInstanceId: `hub-${repoId}`,
            authorityGeneration: index + 1,
          }),
        ]),
      ),
    );
    let active = 0;
    let mostActive = 0;
    const slow = delegate(store, {
      async readFile(oid, path, bounds) {
        if (!path.startsWith("repos/"))
          return store.readFile(oid, path, bounds);
        active += 1;
        mostActive = Math.max(mostActive, active);
        // Later subjects answer sooner, so answers settle out of order.
        const turns = 30 - (Number(path.slice(6, 10)) - 5000);
        for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
        active -= 1;
        return store.readFile(oid, path, bounds);
      },
    });

    const results = await service(slow).verifyMany(subjects);

    expect(mostActive).toBe(4);
    expect(results).toHaveLength(subjects.length);
    expect(results).toMatchObject(
      subjects.map(({ repoId }, index) => ({
        mode: "managed",
        subject: { repoId },
        pinnedInstanceId: `hub-${repoId}`,
        authorityGeneration: index + 1,
      })),
    );
  });

  test("each subject gets the answer it gets alone, whatever its neighbours' records hold and in any order", async () => {
    const repo = (repoId: string): RepositorySubject => ({ ...REPO, repoId });
    const [denied, corrupt, deleted, absent, moved] = [
      "6001",
      "6002",
      "6003",
      "6004",
      "6005",
    ].map(repo) as [
      RepositorySubject,
      RepositorySubject,
      RepositorySubject,
      RepositorySubject,
      RepositorySubject,
    ];
    const files = {
      [REPO_PATH]: recordText(),
      [FORK_PATH]: UNMANAGED,
      [await registryPath(TRACKER)]: unmanagedRecordText(),
      [await registryPath(denied)]: recordText(),
      [await registryPath(corrupt)]: "{}\n",
    };
    const store = new MemoryGitRefStore();
    const root = await append(store, {
      ...files,
      [await registryPath(deleted)]: recordText(),
    });
    store.forceRewrite(
      BRANCH,
      await store.forgeCommit({ parents: [root], files }),
    );
    store.deny(await registryPath(denied));
    store.markRepositoryTransferred(moved);
    const subjects: SourceSubject[] = [
      denied,
      REPO,
      corrupt,
      TRACKER,
      deleted,
      absent,
      FORK,
      moved,
      REPO,
      { ...REPO, ownerId: "owner-2" },
      { ...TRACKER, trackerNamespace: "namespace-8" },
    ];

    const alone = await oneByOne(subjects, () => service(store));
    expect(alone).toMatchObject([
      refused("registry-denied"),
      { mode: "managed", subject: REPO },
      refused("record-corrupt"),
      { mode: "unmanaged", subject: TRACKER },
      refused("history-disputed"),
      { mode: "unmanaged", proof: "verified-absence", subject: absent },
      { mode: "unmanaged", proof: "explicit-record", subject: FORK },
      refused("transfer-history-unverified"),
      { mode: "managed", subject: REPO },
      refused("outside-registry"),
      refused("tracker-unproven"),
    ]);
    for (let turn = 0; turn < subjects.length; turn += 1) {
      const rotate = <T>(list: readonly T[]) => [
        ...list.slice(turn),
        ...list.slice(0, turn),
      ];
      expect(await service(store).verifyMany(rotate(subjects))).toEqual(
        rotate(alone),
      );
    }
  });

  test("the shared declaration, valid, contradicted or invalid, answers each subject as it does alone", async () => {
    const subjects = [REPO, FORK, THIRD, { ...REPO, repoId: "6004" }, TRACKER];
    const records = {
      [REPO_PATH]: recordText(),
      [FORK_PATH]: UNMANAGED,
      [THIRD_PATH]: "{}\n",
      [await registryPath(TRACKER)]: recordText(),
    };
    for (const [declared, expected] of [
      [
        NEVER_ENROLLED,
        [
          refused("namespace-declaration-contradicted"),
          { mode: "unmanaged", proof: "explicit-record" },
          refused("record-corrupt"),
          { mode: "unmanaged", proof: "namespace-never-enrolled" },
          { mode: "managed" },
        ],
      ],
      [
        "{}\n",
        [
          refused("namespace-declaration-invalid"),
          refused("namespace-declaration-invalid"),
          refused("record-corrupt"),
          refused("namespace-declaration-invalid"),
          refused("namespace-declaration-invalid"),
        ],
      ],
    ] as const) {
      const store = await seededStore({
        ...records,
        [ORG_DEFAULT_PATH]: declared,
      });
      const together = await service(store).verifyMany(subjects);
      expect(together).toMatchObject([...expected]);
      expect(together).toEqual(await oneByOne(subjects, () => service(store)));
    }
  });

  test("a deadline that ends in the middle refuses the subjects not reached and keeps the answers proven", async () => {
    const subjects = Array.from({ length: 9 }, (_, index) => ({
      ...REPO,
      repoId: String(7000 + index),
    }));
    const store = await seededStore(
      Object.fromEntries(
        subjects.map(({ repoId }) => [`repos/${repoId}.json`, recordText()]),
      ),
    );
    const clock = manualClock();
    const late = delegate(store, {
      readFile(oid, path, bounds) {
        if (path === "repos/7008.json") clock.advance(15_001);
        return store.readFile(oid, path, bounds);
      },
    });
    const results = await service(late, clock).verifyMany(subjects);
    expect(results[0]).toMatchObject({ mode: "managed", subject: subjects[0] });
    expect(results[8]).toMatchObject(refused("deadline-passed"));
  });

  test("a caller that changes its list during the call cannot change what an answer is about", async () => {
    const store = await seededSubjects();
    const first = { ...REPO };
    const second = { ...REPO };
    const pending = service(store).verifyMany([first, second]);
    first.repoId = THIRD.repoId;
    expect(await pending).toMatchObject([
      { subject: REPO, pinnedInstanceId: "hub-a" },
      { subject: REPO, pinnedInstanceId: "hub-a" },
    ]);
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

  test("a subject whose fields are inherited is answered from its own record", async () => {
    const store = await seededSubjects();
    const inherited = [REPO, TRACKER].map(
      (subject) => Object.create(subject) as SourceSubject,
    );
    const answers = await service(store).verifyMany(inherited);
    expect(answers).toEqual(
      await oneByOne([REPO, TRACKER], () => service(store)),
    );
    expect(answers[0]).toMatchObject({ pinnedInstanceId: "hub-a" });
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
