import { describe, expect, test } from "bun:test";
import { CHECKPOINT_PATH } from "../checkpoint.ts";
import { sha256Hex } from "../digest.ts";
import { serializeOrgDefault } from "../mode-record.ts";
import { isRefusal } from "../refusals.ts";
import { generateCheckpointKeyPair } from "../signing.ts";
import { ORG_DEFAULT_PATH } from "../subjects.ts";
import {
  appendFillerCommits,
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
        if (readRefCalls === 3) return h2;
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
    await recordStarted.promise; // Pass A suspended in record() checking isAncestor(h1, cp1.atCommit)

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
