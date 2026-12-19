import { describe, expect, test } from "bun:test";
import {
  CHECKPOINT_PATH,
  type Checkpoint,
  parseCheckpoint,
  serializeCheckpoint,
} from "../checkpoint.ts";
import { sha256Hex } from "../digest.ts";
import { serializeOrgDefault } from "../mode-record.ts";
import { isRefusal } from "../refusals.ts";
import { generateCheckpointKeyPair } from "../signing.ts";
import { ORG_DEFAULT_PATH, registryPath } from "../subjects.ts";
import {
  appendFillerCommits,
  signCheckpoint,
  withKeys,
} from "./checkpoint-fixtures.ts";
import {
  append,
  BRANCH,
  FORK,
  LOCATION,
  manualClock,
  OTHER_LOCATION,
  REPO,
  REPO_PATH,
  recordText,
  refused,
  START_MS,
  seededStore,
} from "./fixtures.ts";

describe("checkpoint authority and continuity checks fail closed", () => {
  test("forged, tampered, unattributable, wrong-registry and corrupt checkpoints are refused", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const rogue = await generateCheckpointKeyPair("rogue-k1");

    async function setupWithCheckpoint() {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      const cp = await bindings.checkpoint({ signer: trusted.signer });
      expect(isRefusal(cp)).toBe(false);
      const head = (await store.readRef(BRANCH)) as string;
      const text = (await store.readFile(head, CHECKPOINT_PATH)) as string;
      const parsed = parseCheckpoint(text);
      if (!parsed.ok) throw new Error(parsed.problem);
      return { store, clock, checkpoint: parsed.value, text };
    }

    // 1. Reader with no configured checkpoint keys refuses any checkpoint.
    {
      const { store } = await setupWithCheckpoint();
      expect(await withKeys(store, []).verify(REPO)).toMatchObject(
        refused("checkpoint-untrusted"),
      );
    }

    // 2. Reader with a different trusted key refuses the checkpoint.
    {
      const { store } = await setupWithCheckpoint();
      expect(
        await withKeys(store, [rogue.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-untrusted"));
    }

    // 3. Checkpoint signed by an untrusted key is refused.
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
      const forged = await signCheckpoint(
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
          commitHeight: 2,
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
        rogue.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: forged }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-untrusted"));
    }

    // 4. Tampered payload bytes under an existing signature are refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      const { checkpoint } = await setupWithCheckpoint();
      const atCommit = (await store.readRef(BRANCH)) as string;
      const root = (await store.readCommit(atCommit)).parents[0] as string;
      const rec = (await store.readFile(atCommit, REPO_PATH)) as string;
      const tampered: Checkpoint = {
        ...checkpoint,
        rootCommit: root,
        atCommit,
        subjects: {
          [REPO_PATH]: {
            digest: await sha256Hex(rec),
            record: JSON.parse(rec),
            everManaged: true,
          },
        },
      };
      await append(
        store,
        { [CHECKPOINT_PATH]: serializeCheckpoint(tampered) },
        START_MS + 10,
      );
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-untrusted"));
    }

    // 5. Cross-registry replay (valid signature for OTHER_LOCATION) is refused on LOCATION.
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
      const otherReg = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 1,
          registry: {
            forgeId: OTHER_LOCATION.forgeId,
            ownerId: OTHER_LOCATION.ownerId,
            repository: OTHER_LOCATION.repository,
            branch: OTHER_LOCATION.branch,
          },
          rootCommit: root,
          atCommit,
          commitHeight: 2,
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
      await append(store, { [CHECKPOINT_PATH]: otherReg }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-untrusted"));
    }

    // 6. Corrupt / non-canonical checkpoint JSON is refused.
    {
      const store = await seededStore();
      await append(store, { [CHECKPOINT_PATH]: "{not json\n" }, START_MS + 1);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-corrupt"));
    }

    // 7. checkpoint() refuses an untrusted signer before writing anything.
    {
      const store = await seededStore();
      const beforeHead = await store.readRef(BRANCH);
      expect(
        await withKeys(store, [trusted.publicKey]).checkpoint({
          signer: rogue.signer,
        }),
      ).toMatchObject(refused("checkpoint-untrusted"));
      expect(await store.readRef(BRANCH)).toBe(beforeHead);
    }
  });

  test("a checkpoint that contradicts the tree at atCommit is refused even when validly signed", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // Case A: checkpoint omits REPO even though repos/1001.json exists at atCommit.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      const atCommit = (await store.readRef(BRANCH)) as string;
      const root = (await store.readCommit(atCommit)).parents[0] as string;
      const lying = await signCheckpoint(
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
          commitHeight: 2,
          createdAtMs: START_MS + 10,
          priorCheckpoint: null,
          declaration: null,
          subjects: {},
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: lying }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // Case B: checkpoint alters REPO's pinned instance relative to atCommit.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      const atCommit = (await store.readRef(BRANCH)) as string;
      const root = (await store.readCommit(atCommit)).parents[0] as string;
      const fakeRec = recordText({ pinnedInstanceId: "hub-evil" });
      const lying = await signCheckpoint(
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
          commitHeight: 2,
          createdAtMs: START_MS + 10,
          priorCheckpoint: null,
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(fakeRec),
              record: JSON.parse(fakeRec),
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: lying }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // Case C: checkpoint omits org-default.json that exists at atCommit.
    {
      const decl = serializeOrgDefault({
        schemaVersion: 1,
        mode: "unmanaged",
        neverEnrolled: true,
        updatedAtMs: START_MS,
        priorDigest: null,
      });
      const store = await seededStore();
      const root = (await store.readRef(BRANCH)) as string;
      const atCommit = await append(
        store,
        { [ORG_DEFAULT_PATH]: decl },
        START_MS,
      );
      const lying = await signCheckpoint(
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
          commitHeight: 2,
          createdAtMs: START_MS + 10,
          priorCheckpoint: null,
          declaration: null,
          subjects: {},
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: lying }, START_MS + 10);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }
  });

  test("a checkpoint that contradicts its prior checkpoint is refused", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    async function baseWithCp1() {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      const cp1 = await bindings.checkpoint({ signer: trusted.signer });
      if (isRefusal(cp1)) throw new Error(cp1.reason);
      const cp1Text = (await store.readFile(
        cp1.commitOid,
        CHECKPOINT_PATH,
      )) as string;
      const parsed = parseCheckpoint(cp1Text);
      if (!parsed.ok) throw new Error(parsed.problem);
      return { store, clock, cp1, cp1Parsed: parsed.value, cp1Text };
    }

    // Subcase 1: checkpoint #2 drops REPO.
    {
      const { store, cp1, cp1Parsed, cp1Text } = await baseWithCp1();
      const dropped = await store.forgeCommit({
        parents: [cp1.commitOid],
        files: {
          "README.md": "Source bindings.\n",
          [CHECKPOINT_PATH]: cp1Text,
        },
      });
      await store.updateRef(BRANCH, dropped, cp1.commitOid);
      const badCp2 = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 2,
          registry: cp1Parsed.registry,
          rootCommit: cp1Parsed.rootCommit,
          atCommit: dropped,
          commitHeight: cp1Parsed.commitHeight + 2,
          createdAtMs: START_MS + 100,
          priorCheckpoint: {
            sequence: 1,
            commitOid: cp1.commitOid,
            atCommit: cp1.atCommit,
            digest: cp1.digest,
          },
          declaration: null,
          subjects: {},
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: badCp2 }, START_MS + 100);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // Subcase 2: checkpoint #2 resets sequence to 1 and drops priorCheckpoint link.
    {
      const { store, cp1, cp1Parsed } = await baseWithCp1();
      const resetCp = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 1,
          registry: cp1Parsed.registry,
          rootCommit: cp1Parsed.rootCommit,
          atCommit: cp1.commitOid,
          commitHeight: cp1Parsed.commitHeight + 1,
          createdAtMs: START_MS + 100,
          priorCheckpoint: null,
          declaration: null,
          subjects: cp1Parsed.subjects,
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: resetCp }, START_MS + 100);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // Subcase 3: checkpoint #2 lowers REPO's authorityGeneration.
    {
      const { store, cp1, cp1Parsed } = await baseWithCp1();
      const rec1 = (await store.readFile(cp1.commitOid, REPO_PATH)) as string;
      const lowered = recordText({
        authorityGeneration: 0,
        updatedAtMs: START_MS + 50,
        priorDigest: await sha256Hex(rec1),
      });
      const badAt = await append(
        store,
        { [REPO_PATH]: lowered },
        START_MS + 50,
      );
      const badCp2 = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 2,
          registry: cp1Parsed.registry,
          rootCommit: cp1Parsed.rootCommit,
          atCommit: badAt,
          commitHeight: cp1Parsed.commitHeight + 2,
          createdAtMs: START_MS + 100,
          priorCheckpoint: {
            sequence: 1,
            commitOid: cp1.commitOid,
            atCommit: cp1.atCommit,
            digest: cp1.digest,
          },
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(lowered),
              record: JSON.parse(lowered),
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: badCp2 }, START_MS + 100);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // Subcase 4: checkpoint #2 performs an undrained managed -> unmanaged removal (even across multiple commits).
    {
      const { store, cp1, cp1Parsed } = await baseWithCp1();
      const rec1 = (await store.readFile(cp1.commitOid, REPO_PATH)) as string;
      const mid = recordText({
        authorityGeneration: 1,
        updatedAtMs: START_MS + 40,
        priorDigest: await sha256Hex(rec1),
      });
      await append(store, { [REPO_PATH]: mid }, START_MS + 40);
      const undrained = recordText({
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 2,
        updatedAtMs: START_MS + 50,
        priorDigest: await sha256Hex(mid),
      });
      const badAt = await append(
        store,
        { [REPO_PATH]: undrained },
        START_MS + 50,
      );
      const badCp2 = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 2,
          registry: cp1Parsed.registry,
          rootCommit: cp1Parsed.rootCommit,
          atCommit: badAt,
          commitHeight: cp1Parsed.commitHeight + 3,
          createdAtMs: START_MS + 100,
          priorCheckpoint: {
            sequence: 1,
            commitOid: cp1.commitOid,
            atCommit: cp1.atCommit,
            digest: cp1.digest,
          },
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(undrained),
              record: JSON.parse(undrained),
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: badCp2 }, START_MS + 100);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject({
        ...refused("checkpoint-corrupt"),
        reason: expect.stringContaining("without a drained removal"),
      });
    }
  });

  test("append-only rules and namespace declaration hold across a checkpoint", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. Breaking priorDigest after a checkpoint is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      expect(
        isRefusal(await bindings.checkpoint({ signer: trusted.signer })),
      ).toBe(false);
      await append(
        store,
        {
          [REPO_PATH]: recordText({
            authorityGeneration: 2,
            pinnedInstanceId: "hub-b",
            updatedAtMs: START_MS + 20,
            priorDigest: "0".repeat(64),
          }),
        },
        START_MS + 20,
      );
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("history-disputed"));
    }

    // 2. Deleting a checkpointed subject after the checkpoint is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      expect(
        isRefusal(await bindings.checkpoint({ signer: trusted.signer })),
      ).toBe(false);
      const head = (await store.readRef(BRANCH)) as string;
      const cpText = (await store.readFile(head, CHECKPOINT_PATH)) as string;
      const dropped = await store.forgeCommit({
        parents: [head],
        files: { "README.md": "Source bindings.\n", [CHECKPOINT_PATH]: cpText },
      });
      await store.updateRef(BRANCH, dropped, head);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("history-disputed"));
    }

    // 3. Adding org-default.json after a checkpoint where REPO was managed (then drained-removed) is refused.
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
            updatedAtMs: START_MS + 30,
            priorDigest: null,
          }),
        },
        START_MS + 30,
      );
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("namespace-declaration-contradicted"));
    }

    // 4. Deleting checkpoint.json after it was written is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      expect(
        isRefusal(await bindings.checkpoint({ signer: trusted.signer })),
      ).toBe(false);
      const head = (await store.readRef(BRANCH)) as string;
      const rec = (await store.readFile(head, REPO_PATH)) as string;
      const dropped = await store.forgeCommit({
        parents: [head],
        files: { "README.md": "Source bindings.\n", [REPO_PATH]: rec },
      });
      await store.updateRef(BRANCH, dropped, head);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("history-disputed"));
    }

    // 5. Rolling checkpoint.json back to an earlier valid checkpoint is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      const cp1 = await bindings.checkpoint({ signer: trusted.signer });
      if (isRefusal(cp1)) throw new Error(cp1.reason);
      const cp1Text = (await store.readFile(
        cp1.commitOid,
        CHECKPOINT_PATH,
      )) as string;
      clock.advance(10);
      await bindings.activate(FORK, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      expect(
        isRefusal(await bindings.checkpoint({ signer: trusted.signer })),
      ).toBe(false);
      await append(store, { [CHECKPOINT_PATH]: cp1Text }, START_MS + 40);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // 6. checkpoint() refuses to sign over a subject created and deleted strictly between checkpoints.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      const added = await append(
        store,
        { [await registryPath(FORK)]: recordText() },
        START_MS + 1,
      );
      const deleted = await store.forgeCommit({
        parents: [added],
        files: { "README.md": "Source bindings.\n" },
      });
      await store.updateRef(BRANCH, deleted, added);
      expect(
        await bindings.checkpoint({ signer: trusted.signer }),
      ).toMatchObject(refused("history-disputed"));
    }
  });

  test("a reader that remembered a head before a checkpoint detects a rewritten branch and accepts legitimate advancement", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. Legitimate advance past a checkpoint succeeds for a reader that verified before it.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const reader = withKeys(store, [trusted.publicKey], clock);
      await reader.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
      expect(await reader.verify(REPO)).toMatchObject({ mode: "managed" });

      await appendFillerCommits(store, 20, "advance", START_MS + 10);
      clock.advance(50);
      expect(
        isRefusal(await reader.checkpoint({ signer: trusted.signer })),
      ).toBe(false);
      await appendFillerCommits(store, 5, "after-cp", START_MS + 100);

      expect(await reader.verify(REPO)).toMatchObject({
        mode: "managed",
        pinnedInstanceId: "hub-a",
        authorityGeneration: 1,
      });
    }

    // 2. Force-rewriting the branch to a fork carrying a validly signed checkpoint is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const root = (await store.readRef(BRANCH)) as string;
      const reader = withKeys(store, [trusted.publicKey], clock);
      await reader.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
      expect(await reader.verify(REPO)).toMatchObject({
        mode: "managed",
        pinnedInstanceId: "hub-a",
      });

      const altCommit = await store.writeCommit({
        parent: root,
        files: { [REPO_PATH]: recordText({ pinnedInstanceId: "hub-evil" }) },
        message: "alternate branch",
        timeMs: START_MS + 5,
      });
      store.forceRewrite(BRANCH, altCommit);
      clock.advance(20);
      expect(
        isRefusal(
          await withKeys(store, [trusted.publicKey], clock).checkpoint({
            signer: trusted.signer,
          }),
        ),
      ).toBe(false);

      expect(await reader.verify(REPO)).toMatchObject(
        refused("history-rewritten"),
      );
    }

    // 3. Rewinding the branch to a pre-checkpoint commit is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const reader = withKeys(store, [trusted.publicKey], clock);
      await reader.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
      const beforeCp = (await store.readRef(BRANCH)) as string;
      clock.advance(10);
      expect(
        isRefusal(await reader.checkpoint({ signer: trusted.signer })),
      ).toBe(false);
      expect(await reader.verify(REPO)).toMatchObject({ mode: "managed" });

      store.forceRewrite(BRANCH, beforeCp);
      expect(await reader.verify(REPO)).toMatchObject(
        refused("history-rewritten"),
      );
    }
  });

  test("priorCheckpoint on another branch, wrong rootCommit at commitHeight 2, and invalid checkpointKeys are refused", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. commitHeight 2 naming an unrelated orphan rootCommit is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      const atCommit = (await store.readRef(BRANCH)) as string;
      const rec = (await store.readFile(atCommit, REPO_PATH)) as string;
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
          commitHeight: 2,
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

    // 2. priorCheckpoint.commitOid on a forked commit not an ancestor of atCommit is refused.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(10);
      const cp1 = await bindings.checkpoint({ signer: trusted.signer });
      if (isRefusal(cp1)) throw new Error(cp1.reason);
      const cp1Text = (await store.readFile(
        cp1.commitOid,
        CHECKPOINT_PATH,
      )) as string;
      const cp1Parsed = parseCheckpoint(cp1Text);
      if (!cp1Parsed.ok) throw new Error(cp1Parsed.problem);

      const fakePriorCommit = await store.writeCommit({
        parent: cp1.atCommit,
        files: { [CHECKPOINT_PATH]: cp1Text },
        message: "sibling copy of checkpoint 1",
        timeMs: START_MS + 15,
      });
      expect(fakePriorCommit).not.toBe(cp1.commitOid);

      clock.advance(10);
      const afterCommit = await append(
        store,
        { "repos/extra.json": recordText({ updatedAtMs: START_MS + 20 }) },
        START_MS + 20,
      );
      const extraText = (await store.readFile(
        afterCommit,
        "repos/extra.json",
      )) as string;
      const badCp2 = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 2,
          registry: cp1Parsed.value.registry,
          rootCommit: cp1Parsed.value.rootCommit,
          atCommit: afterCommit,
          commitHeight: cp1Parsed.value.commitHeight + 2,
          createdAtMs: START_MS + 30,
          priorCheckpoint: {
            sequence: 1,
            commitOid: fakePriorCommit,
            atCommit: cp1.atCommit,
            digest: cp1.digest,
          },
          declaration: null,
          subjects: {
            ...cp1Parsed.value.subjects,
            "repos/extra.json": {
              digest: await sha256Hex(extraText),
              record: JSON.parse(extraText),
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: badCp2 }, START_MS + 30);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(refused("checkpoint-disputed"));
    }

    // 3. Invalid checkpointKeys configuration fails closed as a refusal.
    {
      const store = await seededStore();
      expect(
        await withKeys(store, [trusted.publicKey, trusted.publicKey]).verify(
          REPO,
        ),
      ).toMatchObject(refused("checkpoint-keys-invalid"));
      expect(
        await withKeys(store, [
          { keyId: "k", publicKey: "not-32-bytes" },
        ]).verify(REPO),
      ).toMatchObject(refused("checkpoint-keys-invalid"));
    }
  });
});
