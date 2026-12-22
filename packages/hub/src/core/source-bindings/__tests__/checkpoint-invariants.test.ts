import { describe, expect, test } from "bun:test";
import type { Checkpoint, CheckpointPayload } from "../checkpoint.ts";
import { sha256Hex } from "../digest.ts";
import { type ModeRecord, serializeOrgDefault } from "../mode-record.ts";
import { isRefusal, messageOf, Refused, refuse } from "../refusals.ts";
import { generateCheckpointKeyPair } from "../signing.ts";
import { ORG_DEFAULT_PATH, CHECKPOINT_PATH } from "../subjects.ts";
import {
  appendFillerCommits,
  refusedWith,
  signCheckpoint,
  withKeys,
} from "./checkpoint-fixtures.ts";
import {
  append,
  BRANCH,
  delegate,
  FORK,
  LOCATION,
  manualClock,
  REPO,
  REPO_PATH,
  recordText,
  refused,
  START_MS,
  seededStore,
} from "./fixtures.ts";

describe("checkpoint continuity, history alignment, and concurrency invariants", () => {
  test("interleaved async Continuity.record never rewinds a remembered head backwards", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const clock = manualClock(START_MS);
    await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    const h0 = (await store.readRef(BRANCH)) as string;
    const h1 = await appendFillerCommits(store, 1, "step-1", START_MS + 1);
    await appendFillerCommits(store, 1, "pre-cp", START_MS + 3);
    clock.advance(5);
    const cp1 = await withKeys(store, [trusted.publicKey], clock).checkpoint({
      signer: trusted.signer,
    });
    if (isRefusal(cp1)) throw new Error(cp1.reason);
    const h2 = await appendFillerCommits(store, 1, "step-2", START_MS + 10);
    const h3 = await appendFillerCommits(store, 1, "step-3", START_MS + 20);

    // Pause Pass A inside record()'s async isAncestor(h1, cp1.atCommit) while Pass C advances #head to h3.
    // Pass B must record h1 first, or Pass A finds #head still at h0 and never asks; so Pass A's head read waits for it.
    const passBRecorded = Promise.withResolvers<void>();
    const recordStarted = Promise.withResolvers<void>();
    const releaseRecord = Promise.withResolvers<void>();
    let readRefCalls = 0;
    let isAncestorCalls = 0;
    const controlled = delegate(store, {
      async readRef(branch) {
        readRefCalls += 1;
        // Call 1: seed reader at h0; Call 2: Pass B reads h1; Call 3: Pass A reads h2; Call 4: Pass C reads h3.
        if (readRefCalls === 1) return h0;
        if (readRefCalls === 2) return h1;
        if (readRefCalls === 3) {
          await passBRecorded.promise;
          return h2;
        }
        if (readRefCalls === 4) return h3;
        return store.readRef(branch);
      },
      async isAncestor(ancestor, descendant) {
        const result = await store.isAncestor(ancestor, descendant);
        if (ancestor === h1 && descendant === cp1.atCommit) {
          isAncestorCalls += 1;
          if (isAncestorCalls === 1) {
            recordStarted.resolve();
            await releaseRecord.promise;
          }
        }
        return result;
      },
    });

    const reader = withKeys(controlled, [trusted.publicKey], clock);
    expect(await reader.verify(REPO)).toMatchObject({ mode: "managed" }); // #head = h0
    // Start Pass A (captures known = h0, reads h2) and Pass B (captures known = h0, reads h1).
    const passB = reader.verify(REPO);
    const passA = reader.verify(REPO);
    expect(await passB).toMatchObject({ mode: "managed" }); // #head = h1
    passBRecorded.resolve();
    // Pass A suspended in record() checking isAncestor(h1, cp1.atCommit); one that ends without asking fails here.
    await Promise.race([recordStarted.promise, passA]);
    expect(isAncestorCalls).toBe(1);

    // Pass C runs while Pass A is suspended and advances #head to h3.
    expect(await reader.verify(REPO)).toMatchObject({ mode: "managed" }); // #head = h3
    releaseRecord.resolve();
    expect(await passA).toMatchObject({ mode: "managed" }); // MUST NOT rewind #head from h3 to h2

    // Rewinding the branch back to h2 MUST still be detected as history-rewritten!
    store.forceRewrite(BRANCH, h2);
    expect(await reader.verify(REPO)).toMatchObject(
      refused("history-rewritten"),
    );
  });

  test("drainedRemoval is forbidden on never-managed histories and immutable across unmanaged edits", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. First-ever unmanaged record carrying drainedRemoval is refused both on verify and checkpoint.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await append(
        store,
        {
          [REPO_PATH]: recordText({
            mode: "unmanaged",
            pinnedInstanceId: null,
            authorityGeneration: 1,
            drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS },
          }),
        },
        START_MS,
      );
      const bindings = withKeys(store, [trusted.publicKey], clock);
      expect(await bindings.verify(REPO)).toMatchObject(
        refused("history-disputed"),
      );
      expect(
        await bindings.checkpoint({ signer: trusted.signer }),
      ).toMatchObject(refused("history-disputed"));
    }

    // 2. Stripping drainedRemoval on unmanaged -> unmanaged is refused before any checkpoint can commit.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      await bindings.remove(REPO, {
        instanceId: "hub-a",
        expectedGeneration: 1,
        drainedRemoval: {
          authorizedBy: "owner-1",
          drainedAtMs: clock.nowMs(),
        },
        unresolvedSends: 0,
      });
      const prevHead = (await store.readRef(BRANCH)) as string;
      const removedText = (await store.readFile(prevHead, REPO_PATH)) as string;
      const stripped = recordText({
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 2,
        updatedAtMs: START_MS + 20,
        priorDigest: await sha256Hex(removedText),
      });
      await append(store, { [REPO_PATH]: stripped }, START_MS + 20);
      clock.advance(20);
      expect(await bindings.verify(REPO)).toMatchObject(
        refused("history-disputed"),
      );
      const headBefore = await store.readRef(BRANCH);
      expect(
        await bindings.checkpoint({ signer: trusted.signer }),
      ).toMatchObject(refused("history-disputed"));
      expect(await store.readRef(BRANCH)).toBe(headBefore);
    }
  });

  test("sequence-1 checkpoints at commitHeight >= 3 refuse orphan rootCommit, merge commits, and height mismatches", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. Orphan rootCommit at commitHeight 3.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      await appendFillerCommits(store, 1, "extra", START_MS + 5);
      const atCommit = (await store.readRef(BRANCH)) as string;
      const rec = (await store.readFile(atCommit, REPO_PATH)) as string;
      const extra = (await store.readFile(
        atCommit,
        "repos/extra.json",
      )) as string;
      const orphanRoot = await store.forgeCommit({
        parents: [],
        files: { "README.md": "Other root.\n" },
      });
      const badCp = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 1,
          registry: {
            forgeId: LOCATION.forgeId,
            ownerId: LOCATION.ownerId,
            repository: LOCATION.repository,
            branch: LOCATION.branch,
          },
          rootCommit: orphanRoot,
          atCommit,
          commitHeight: 3,
          createdAtMs: START_MS + 10,
          priorCheckpoint: null,
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(rec),
              record: JSON.parse(rec),
              everManaged: true,
            },
            "repos/extra.json": {
              digest: await sha256Hex(extra),
              record: JSON.parse(extra),
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: badCp }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // 2. Merge commit between rootCommit and atCommit at commitHeight 3.
    {
      const store = await seededStore();
      const root = (await store.readRef(BRANCH)) as string;
      const side = await store.writeCommit({
        parent: root,
        files: { "repos/side.json": recordText() },
        message: "side",
        timeMs: START_MS + 1,
      });
      const rec = recordText({ updatedAtMs: START_MS + 2 });
      const merge = await store.forgeCommit({
        parents: [root, side],
        files: { "README.md": "Source bindings.\n", [REPO_PATH]: rec },
      });
      await store.updateRef(BRANCH, merge, root);
      const atCommit = await store.writeCommit({
        parent: merge,
        files: { "README.md": "Source bindings.\n" },
        message: "after merge",
        timeMs: START_MS + 3,
      });
      await store.updateRef(BRANCH, atCommit, merge);
      const badCp = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 1,
          registry: {
            forgeId: LOCATION.forgeId,
            ownerId: LOCATION.ownerId,
            repository: LOCATION.repository,
            branch: LOCATION.branch,
          },
          rootCommit: root,
          atCommit,
          commitHeight: 3,
          createdAtMs: START_MS + 10,
          priorCheckpoint: null,
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(rec),
              record: JSON.parse(rec),
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: badCp }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // 3. commitHeight 3 claimed on a direct child of rootCommit.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      const atCommit = (await store.readRef(BRANCH)) as string;
      const root = (await store.readCommit(atCommit)).parents[0] as string;
      const rec = (await store.readFile(atCommit, REPO_PATH)) as string;
      const badCp = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 1,
          registry: {
            forgeId: LOCATION.forgeId,
            ownerId: LOCATION.ownerId,
            repository: LOCATION.repository,
            branch: LOCATION.branch,
          },
          rootCommit: root,
          atCommit,
          commitHeight: 3,
          createdAtMs: START_MS + 10,
          priorCheckpoint: null,
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(rec),
              record: JSON.parse(rec),
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: badCp }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }
  });

  test("post-checkpoint org-default.json is refused even when verifying a different unmanaged repository", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const clock = manualClock(START_MS);
    const bindings = withKeys(store, [trusted.publicKey], clock);
    await bindings.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
    clock.advance(10);
    expect(
      isRefusal(await bindings.checkpoint({ signer: trusted.signer })),
    ).toBe(false);
    await append(
      store,
      {
        [ORG_DEFAULT_PATH]: serializeOrgDefault({
          schemaVersion: 1,
          mode: "unmanaged",
          neverEnrolled: true,
          updatedAtMs: START_MS + 20,
          priorDigest: null,
        }),
      },
      START_MS + 20,
    );
    // FORK itself has no record, yet REPO is everManaged in the loaded checkpoint.
    expect(await bindings.verify(FORK)).toMatchObject(
      refused("namespace-declaration-contradicted"),
    );
  });

  test("checkpoint() fails closed when listFiles and readFile disagree on a subject path", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const clock = manualClock(START_MS);
    const broken = delegate(store, {
      async listFiles(oid) {
        return [...(await store.listFiles(oid)), "repos/ghost.json"];
      },
    });
    expect(
      await withKeys(broken, [trusted.publicKey], clock).checkpoint({
        signer: trusted.signer,
      }),
    ).toMatchObject(refused("history-unreadable"));
  });
});

const REGISTRY_ID = {
  forgeId: LOCATION.forgeId,
  ownerId: LOCATION.ownerId,
  repository: LOCATION.repository,
  branch: LOCATION.branch,
};

async function seedSequence1Store(
  signer: Awaited<ReturnType<typeof generateCheckpointKeyPair>>["signer"],
  recText: string,
  everManaged: boolean,
) {
  const store = await seededStore();
  const root = (await store.readRef(BRANCH)) as string;
  const atCommit = await append(store, { [REPO_PATH]: recText }, START_MS);
  const payload: CheckpointPayload = {
    schemaVersion: 1,
    sequence: 1,
    registry: REGISTRY_ID,
    rootCommit: root,
    atCommit,
    commitHeight: 2,
    createdAtMs: START_MS + 10,
    priorCheckpoint: null,
    declaration: null,
    subjects: {
      [REPO_PATH]: {
        digest: await sha256Hex(recText),
        record: JSON.parse(recText) as ModeRecord,
        everManaged,
      },
    },
  };
  await append(
    store,
    { [CHECKPOINT_PATH]: await signCheckpoint(payload, signer) },
    START_MS + 10,
  );
  return store;
}

async function buildPostRemovalCp2Store(
  trusted: Awaited<ReturnType<typeof generateCheckpointKeyPair>>,
  nextRecord: ModeRecord,
  nextEverManaged: boolean,
) {
  const store = await seededStore();
  const clock = manualClock(START_MS);
  const bindings = withKeys(store, [trusted.publicKey], clock);
  await bindings.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
  clock.advance(10);
  await bindings.remove(REPO, {
    instanceId: "hub-a",
    expectedGeneration: 1,
    drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: clock.nowMs() },
    unresolvedSends: 0,
  });
  clock.advance(10);
  const cp1Res = await bindings.checkpoint({ signer: trusted.signer });
  if (isRefusal(cp1Res)) throw new Error(cp1Res.reason);
  const cp1Text = (await store.readFile(
    cp1Res.commitOid,
    CHECKPOINT_PATH,
  )) as string;
  const cp1 = JSON.parse(cp1Text) as Checkpoint;
  const filler = await appendFillerCommits(store, 1, "extra", START_MS + 30);
  const nextText = recordText(nextRecord);
  const atCommit = await append(
    store,
    { [REPO_PATH]: nextText },
    START_MS + 40,
  );
  const extraText = (await store.readFile(
    filler,
    "repos/extra.json",
  )) as string;
  const cp2Payload: CheckpointPayload = {
    schemaVersion: 1,
    sequence: 2,
    registry: REGISTRY_ID,
    rootCommit: cp1.rootCommit,
    atCommit,
    commitHeight: cp1.commitHeight + 3,
    createdAtMs: START_MS + 50,
    priorCheckpoint: {
      sequence: 1,
      commitOid: cp1Res.commitOid,
      atCommit: cp1.atCommit,
      digest: await sha256Hex(cp1Text),
    },
    declaration: null,
    subjects: {
      [REPO_PATH]: {
        digest: await sha256Hex(nextText),
        record: nextRecord,
        everManaged: nextEverManaged,
      },
      "repos/extra.json": {
        digest: await sha256Hex(extraText),
        record: JSON.parse(extraText) as ModeRecord,
        everManaged: true,
      },
    },
  };
  await append(
    store,
    { [CHECKPOINT_PATH]: await signCheckpoint(cp2Payload, trusted.signer) },
    START_MS + 50,
  );
  return store;
}

describe("checkpoint everManaged, drainedRemoval, and prior-link invariants", () => {
  test("sequence-1 checkpoints refuse undrained removals, v1 drained unmanaged records, and future drainedAtMs", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const cases: Array<[string, boolean, string]> = [
      [
        recordText({
          mode: "unmanaged",
          pinnedInstanceId: null,
          authorityGeneration: 2,
          updatedAtMs: START_MS + 5,
          priorDigest: "a".repeat(64),
        }),
        true,
        "without a drained removal",
      ],
      [
        recordText({
          mode: "unmanaged",
          pinnedInstanceId: null,
          authorityGeneration: 1,
          updatedAtMs: START_MS + 5,
          priorDigest: null,
          drainedRemoval: {
            authorizedBy: "owner-1",
            drainedAtMs: START_MS + 5,
          },
        }),
        true,
        "first unmanaged version",
      ],
      [
        recordText({
          mode: "unmanaged",
          pinnedInstanceId: null,
          authorityGeneration: 2,
          updatedAtMs: START_MS + 5,
          priorDigest: "a".repeat(64),
          drainedRemoval: {
            authorizedBy: "owner-1",
            drainedAtMs: START_MS + 10,
          },
        }),
        true,
        "drainedAtMs is after updatedAtMs",
      ],
    ];
    for (const [recText, everManaged, expectedReason] of cases) {
      const store = await seedSequence1Store(
        trusted.signer,
        recText,
        everManaged,
      );
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refusedWith("checkpoint-corrupt", expectedReason));
    }
  });

  test("multi-commit checkpoints refuse stripped or unadvanced drainedRemoval and accept valid re-enrollment cycles", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const stripped = await buildPostRemovalCp2Store(
      trusted,
      {
        schemaVersion: 1,
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 2,
        updatedAtMs: START_MS + 40,
        priorDigest: "b".repeat(64),
      },
      true,
    );
    expect(
      await withKeys(stripped, [trusted.publicKey]).verify(REPO),
    ).toMatchObject(
      refusedWith("checkpoint-corrupt", "without a drained removal"),
    );

    const lowGen = await buildPostRemovalCp2Store(
      trusted,
      {
        schemaVersion: 1,
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 3,
        updatedAtMs: START_MS + 40,
        priorDigest: "b".repeat(64),
        drainedRemoval: {
          authorizedBy: "owner-2",
          drainedAtMs: START_MS + 35,
        },
      },
      true,
    );
    expect(
      await withKeys(lowGen, [trusted.publicKey]).verify(REPO),
    ).toMatchObject(
      refusedWith(
        "checkpoint-disputed",
        "without an intervening managed generation",
      ),
    );

    const outOfWindow = await buildPostRemovalCp2Store(
      trusted,
      {
        schemaVersion: 1,
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 4,
        updatedAtMs: START_MS + 40,
        priorDigest: "b".repeat(64),
        drainedRemoval: {
          authorizedBy: "owner-2",
          drainedAtMs: START_MS + 5,
        },
      },
      true,
    );
    expect(
      await withKeys(outOfWindow, [trusted.publicKey]).verify(REPO),
    ).toMatchObject(
      refusedWith(
        "checkpoint-disputed",
        "drain outside the binding transition",
      ),
    );

    const validCycle = await buildPostRemovalCp2Store(
      trusted,
      {
        schemaVersion: 1,
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 4,
        updatedAtMs: START_MS + 40,
        priorDigest: "b".repeat(64),
        drainedRemoval: {
          authorizedBy: "owner-2",
          drainedAtMs: START_MS + 35,
        },
      },
      true,
    );
    expect(
      await withKeys(validCycle, [trusted.publicKey]).verify(REPO),
    ).toMatchObject({ mode: "unmanaged", authorityGeneration: 4 });
  });

  test("checkpoint progression refuses flipping everManaged while keeping the same digest", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const clock = manualClock(START_MS);
    const unmanagedText = recordText({
      mode: "unmanaged",
      pinnedInstanceId: null,
      authorityGeneration: 1,
      updatedAtMs: START_MS,
      priorDigest: null,
    });
    await append(store, { [REPO_PATH]: unmanagedText }, START_MS);
    clock.advance(10);
    const bindings = withKeys(store, [trusted.publicKey], clock);
    const cp1Res = await bindings.checkpoint({ signer: trusted.signer });
    if (isRefusal(cp1Res)) throw new Error(cp1Res.reason);
    const cp1Text = (await store.readFile(
      cp1Res.commitOid,
      CHECKPOINT_PATH,
    )) as string;
    const cp1 = JSON.parse(cp1Text) as Checkpoint;
    const atCommit = await appendFillerCommits(
      store,
      1,
      "other",
      START_MS + 20,
    );
    const otherText = (await store.readFile(
      atCommit,
      "repos/other.json",
    )) as string;
    const forgedManaged = recordText({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 2,
      updatedAtMs: START_MS + 15,
      priorDigest: await sha256Hex(unmanagedText),
    });
    const cp2Payload: CheckpointPayload = {
      schemaVersion: 1,
      sequence: 2,
      registry: REGISTRY_ID,
      rootCommit: cp1.rootCommit,
      atCommit,
      commitHeight: cp1.commitHeight + 2,
      createdAtMs: START_MS + 30,
      priorCheckpoint: {
        sequence: 1,
        commitOid: cp1Res.commitOid,
        atCommit: cp1.atCommit,
        digest: await sha256Hex(cp1Text),
      },
      declaration: null,
      subjects: {
        [REPO_PATH]: {
          // Reuses cp1's digest while flipping everManaged to true with a managed record.
          digest: await sha256Hex(unmanagedText),
          record: JSON.parse(forgedManaged) as ModeRecord,
          everManaged: true,
        },
        "repos/other.json": {
          digest: await sha256Hex(otherText),
          record: JSON.parse(otherText) as ModeRecord,
          everManaged: true,
        },
      },
    };
    await append(
      store,
      { [CHECKPOINT_PATH]: await signCheckpoint(cp2Payload, trusted.signer) },
      START_MS + 30,
    );
    expect(
      await withKeys(store, [trusted.publicKey]).verify(REPO),
    ).toMatchObject(refusedWith("checkpoint-disputed", "changes everManaged"));
  });

  test("verifyPriorLink refuses a prior checkpoint with a mismatched declaration digest", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const root = (await store.readRef(BRANCH)) as string;
    const decl1 = {
      schemaVersion: 1 as const,
      mode: "unmanaged" as const,
      neverEnrolled: true as const,
      updatedAtMs: START_MS,
      priorDigest: null,
    };
    const decl1Text = serializeOrgDefault(decl1);
    const cp1At = await append(
      store,
      { [ORG_DEFAULT_PATH]: decl1Text },
      START_MS,
    );
    const cp1Text = await signCheckpoint(
      {
        schemaVersion: 1,
        sequence: 1,
        registry: REGISTRY_ID,
        rootCommit: root,
        atCommit: cp1At,
        commitHeight: 2,
        createdAtMs: START_MS + 5,
        priorCheckpoint: null,
        declaration: { digest: "0".repeat(64), record: decl1 },
        subjects: {},
      },
      trusted.signer,
    );
    const cp1Commit = await append(
      store,
      { [CHECKPOINT_PATH]: cp1Text },
      START_MS + 5,
    );
    const decl2 = {
      schemaVersion: 1 as const,
      mode: "unmanaged" as const,
      neverEnrolled: true as const,
      updatedAtMs: START_MS + 10,
      priorDigest: await sha256Hex(decl1Text),
    };
    const decl2Text = serializeOrgDefault(decl2);
    await append(store, { [ORG_DEFAULT_PATH]: decl2Text }, START_MS + 10);
    const decl3 = {
      schemaVersion: 1 as const,
      mode: "unmanaged" as const,
      neverEnrolled: true as const,
      updatedAtMs: START_MS + 15,
      priorDigest: await sha256Hex(decl2Text),
    };
    const decl3Text = serializeOrgDefault(decl3);
    const cp2At = await append(
      store,
      { [ORG_DEFAULT_PATH]: decl3Text },
      START_MS + 15,
    );
    const cp2Text = await signCheckpoint(
      {
        schemaVersion: 1,
        sequence: 2,
        registry: REGISTRY_ID,
        rootCommit: root,
        atCommit: cp2At,
        commitHeight: 5,
        createdAtMs: START_MS + 20,
        priorCheckpoint: {
          sequence: 1,
          commitOid: cp1Commit,
          atCommit: cp1At,
          digest: await sha256Hex(cp1Text),
        },
        declaration: { digest: await sha256Hex(decl3Text), record: decl3 },
        subjects: {},
      },
      trusted.signer,
    );
    await append(store, { [CHECKPOINT_PATH]: cp2Text }, START_MS + 20);
    expect(
      await withKeys(store, [trusted.publicKey]).verify(REPO),
    ).toMatchObject(
      refusedWith("checkpoint-corrupt", "mismatched declaration digest"),
    );
  });

  test("refusal errors preserve underlying cause and report error name when message is empty", async () => {
    const rootCause = Object.assign(new TypeError("fixture"), { message: "" });
    expect(messageOf(rootCause)).toBe("TypeError");
    let caught: unknown;
    try {
      refuse("checkpoint-untrusted: wrapped failure", rootCause);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Refused);
    expect((caught as Refused).cause).toBe(rootCause);

    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const res = await withKeys(store, [trusted.publicKey]).checkpoint({
      signer: {
        keyId: trusted.publicKey.keyId,
        async sign() {
          throw Object.assign(new RangeError("fixture"), { message: "" });
        },
      },
    });
    expect(res).toMatchObject(refused("checkpoint-sign-failed: RangeError"));
  });
});
