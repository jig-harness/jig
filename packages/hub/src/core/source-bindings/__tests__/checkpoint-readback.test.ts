import { CHECKPOINT_PATH } from "../subjects.ts";
import { describe, expect, test } from "bun:test";
import type { CheckpointPayload } from "../checkpoint.ts";
import { sha256Hex } from "../digest.ts";
import { type ModeRecord, serializeModeRecord } from "../mode-record.ts";
import { isRefusal } from "../refusals.ts";
import { generateCheckpointKeyPair } from "../signing.ts";
import {
  refusedWith,
  signCheckpoint,
  withKeys,
} from "./checkpoint-fixtures.ts";
import {
  append,
  BRANCH,
  delegate,
  LOCATION,
  manualClock,
  REPO,
  REPO_PATH,
  recordText,
  refused,
  START_MS,
  seededStore,
} from "./fixtures.ts";

const REGISTRY_ID = {
  forgeId: LOCATION.forgeId,
  ownerId: LOCATION.ownerId,
  repository: LOCATION.repository,
  branch: LOCATION.branch,
};

describe("checkpoint readback, continuity pinning, and prior subject digest verification", () => {
  test("applyCheckpoint refuses readback-mismatch when a lying store omits checkpoint.json or returns parent OID", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. writeCommit returns parent OID (no-op) on an already-checkpointed registry and updateRef claims "updated".
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const seeded = withKeys(store, [trusted.publicKey], clock);
      await seeded.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      clock.advance(5);
      // Seed a prior checkpoint so after.checkpoint is non-null and `commit === loadedHead` is the active guard.
      expect(
        isRefusal(await seeded.checkpoint({ signer: trusted.signer })),
      ).toBe(false);
      const lying = delegate(store, {
        async writeCommit(input) {
          return input.parent as string;
        },
        async updateRef() {
          return "updated";
        },
      });
      clock.advance(10);
      expect(
        await withKeys(lying, [trusted.publicKey], clock).checkpoint({
          signer: trusted.signer,
        }),
      ).toMatchObject(refused("readback-mismatch"));
    }

    // 2. writeCommit writes a new commit without checkpoint.json and updateRef claims "updated".
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      const lying = delegate(store, {
        async writeCommit(input) {
          return store.writeCommit({
            ...input,
            files: { "README.md": "Source bindings.\n" },
          });
        },
      });
      clock.advance(10);
      expect(
        await withKeys(lying, [trusted.publicKey], clock).checkpoint({
          signer: trusted.signer,
        }),
      ).toMatchObject(refused("readback-mismatch"));
    }

    // 3. Concurrent successor checkpoint landing on top of our commit settles cleanly on readback.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const other = withKeys(store, [trusted.publicKey], clock);
      await other.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
      clock.advance(10);
      let injected = false;
      const raced = delegate(store, {
        async updateRef(branch, newOid, expectedOldOid) {
          const res = await store.updateRef(branch, newOid, expectedOldOid);
          if (!injected && res === "updated") {
            injected = true;
            clock.advance(5);
            const second = await other.checkpoint({ signer: trusted.signer });
            if (isRefusal(second)) throw new Error(second.reason);
          }
          return res;
        },
      });
      const first = await withKeys(
        raced,
        [trusted.publicKey],
        clock,
      ).checkpoint({ signer: trusted.signer });
      expect(first).toMatchObject({ sequence: 1 });
    }
  });

  test("fresh checkpoint authority pins its pre-swap verified head and refuses signing a force-rewritten fork", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const root = (await store.readRef(BRANCH)) as string;
    const clock = manualClock(START_MS);
    await withKeys(store, [trusted.publicKey], clock).activate(REPO, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    const altFork = await store.writeCommit({
      parent: root,
      files: { "README.md": "Rewritten fork.\n" },
      message: "rewritten fork",
      timeMs: START_MS + 5,
    });

    // Fresh service (continuity.#head === null) experiences a force-rewrite before updateRef lands.
    const rewritten = delegate(store, {
      async updateRef(branch, newOid, expectedOldOid) {
        store.forceRewrite(branch, altFork);
        return store.updateRef(branch, newOid, expectedOldOid);
      },
    });
    clock.advance(10);
    const freshAuthority = withKeys(rewritten, [trusted.publicKey], clock);
    expect(
      await freshAuthority.checkpoint({ signer: trusted.signer }),
    ).toMatchObject(refused("history-rewritten"));
    // Confirm the rewritten fork never received a signed checkpoint.
    expect(await store.readFile(altFork, CHECKPOINT_PATH)).toBeNull();
    expect(await store.readRef(BRANCH)).toBe(altFork);
  });

  test("verify refuses a prior checkpoint whose subject digest disagrees with its embedded record", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. Single-commit step where cp1 has a bogus subject digest and rec2 copies that bogus digest as priorDigest.
    {
      const store = await seededStore();
      const root = (await store.readRef(BRANCH)) as string;
      const rec1Text = recordText({
        authorityGeneration: 1,
        pinnedInstanceId: "hub-a",
        updatedAtMs: START_MS,
        priorDigest: null,
      });
      const c1 = await append(store, { [REPO_PATH]: rec1Text }, START_MS);
      const fakeDigest = "0".repeat(64);
      const cp1Text = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 1,
          registry: REGISTRY_ID,
          rootCommit: root,
          atCommit: c1,
          commitHeight: 2,
          createdAtMs: START_MS + 5,
          priorCheckpoint: null,
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: fakeDigest,
              record: JSON.parse(rec1Text) as ModeRecord,
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      const rec2Text = recordText({
        authorityGeneration: 2,
        pinnedInstanceId: "hub-b",
        updatedAtMs: START_MS + 10,
        priorDigest: fakeDigest,
      });
      const cCp1 = await append(
        store,
        { [CHECKPOINT_PATH]: cp1Text, [REPO_PATH]: rec2Text },
        START_MS + 10,
      );
      const cp2Text = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 2,
          registry: REGISTRY_ID,
          rootCommit: root,
          atCommit: cCp1,
          commitHeight: 3,
          createdAtMs: START_MS + 15,
          priorCheckpoint: {
            sequence: 1,
            commitOid: cCp1,
            atCommit: c1,
            digest: await sha256Hex(cp1Text),
          },
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(rec2Text),
              record: JSON.parse(rec2Text) as ModeRecord,
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: cp2Text }, START_MS + 15);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(
        refusedWith(
          "checkpoint-corrupt",
          "prior checkpoint 1 has a mismatched digest",
        ),
      );
    }

    // 2. Multi-commit gap where cp1 has a bogus subject digest and cp2 has real digests.
    {
      const store = await seededStore();
      const root = (await store.readRef(BRANCH)) as string;
      const rec1Text = recordText({
        authorityGeneration: 1,
        pinnedInstanceId: "hub-a",
        updatedAtMs: START_MS,
        priorDigest: null,
      });
      const c1 = await append(store, { [REPO_PATH]: rec1Text }, START_MS);
      const cp1Text = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 1,
          registry: REGISTRY_ID,
          rootCommit: root,
          atCommit: c1,
          commitHeight: 2,
          createdAtMs: START_MS + 5,
          priorCheckpoint: null,
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: "0".repeat(64),
              record: JSON.parse(rec1Text) as ModeRecord,
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      const cCp1 = await append(
        store,
        { [CHECKPOINT_PATH]: cp1Text },
        START_MS + 5,
      );
      const rec2Text = recordText({
        authorityGeneration: 2,
        pinnedInstanceId: "hub-b",
        updatedAtMs: START_MS + 10,
        priorDigest: await sha256Hex(rec1Text),
      });
      await append(store, { [REPO_PATH]: rec2Text }, START_MS + 10);
      const rec3Text = recordText({
        authorityGeneration: 3,
        pinnedInstanceId: "hub-c",
        updatedAtMs: START_MS + 15,
        priorDigest: await sha256Hex(rec2Text),
      });
      const c3 = await append(store, { [REPO_PATH]: rec3Text }, START_MS + 15);
      const cp2Text = await signCheckpoint(
        {
          schemaVersion: 1,
          sequence: 2,
          registry: REGISTRY_ID,
          rootCommit: root,
          atCommit: c3,
          commitHeight: 5,
          createdAtMs: START_MS + 20,
          priorCheckpoint: {
            sequence: 1,
            commitOid: cCp1,
            atCommit: c1,
            digest: await sha256Hex(cp1Text),
          },
          declaration: null,
          subjects: {
            [REPO_PATH]: {
              digest: await sha256Hex(rec3Text),
              record: JSON.parse(rec3Text) as ModeRecord,
              everManaged: true,
            },
          },
        },
        trusted.signer,
      );
      await append(store, { [CHECKPOINT_PATH]: cp2Text }, START_MS + 20);
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(
        refusedWith(
          "checkpoint-corrupt",
          "prior checkpoint 1 has a mismatched digest",
        ),
      );
    }
  });

  test("checkpoint refuses signers that mutate signing bytes in place and rejects impossible height or generation 0 removals", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    // 1. Custom signer mutating its input buffer in place must fail self-verification and not commit.
    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const bindings = withKeys(store, [trusted.publicKey], clock);
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      });
      const headBefore = await store.readRef(BRANCH);
      clock.advance(10);
      const res = await bindings.checkpoint({
        signer: {
          keyId: trusted.signer.keyId,
          async sign(bytes) {
            bytes[0] = (bytes[0] as number) ^ 0xff;
            return trusted.signer.sign(bytes);
          },
        },
      });
      expect(res).toMatchObject(refused("checkpoint-untrusted"));
      expect(await store.readRef(BRANCH)).toBe(headBefore);
    }

    // 2. commitHeight < sequence is refused as checkpoint-corrupt.
    {
      const store = await seededStore();
      const root = (await store.readRef(BRANCH)) as string;
      const c1 = await append(store, { "README.md": "step 1\n" }, START_MS);
      const payload: CheckpointPayload = {
        schemaVersion: 1,
        sequence: 3,
        registry: REGISTRY_ID,
        rootCommit: root,
        atCommit: c1,
        commitHeight: 2,
        createdAtMs: START_MS + 5,
        priorCheckpoint: {
          sequence: 2,
          commitOid: root,
          atCommit: "a".repeat(40),
          digest: "b".repeat(64),
        },
        declaration: null,
        subjects: {},
      };
      await append(
        store,
        { [CHECKPOINT_PATH]: await signCheckpoint(payload, trusted.signer) },
        START_MS + 5,
      );
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(
        refusedWith("checkpoint-corrupt", "commitHeight lower than sequence"),
      );
    }

    // 3. everManaged unmanaged record at authorityGeneration 0 is refused as checkpoint-corrupt.
    {
      const store = await seededStore();
      const root = (await store.readRef(BRANCH)) as string;
      const impossibleRemoval: ModeRecord = {
        schemaVersion: 1,
        mode: "unmanaged",
        pinnedInstanceId: null,
        authorityGeneration: 0,
        updatedAtMs: START_MS + 5,
        priorDigest: "a".repeat(64),
        drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS + 5 },
      };
      const text = serializeModeRecord(impossibleRemoval);
      const c1 = await append(store, { [REPO_PATH]: text }, START_MS + 5);
      const payload: CheckpointPayload = {
        schemaVersion: 1,
        sequence: 1,
        registry: REGISTRY_ID,
        rootCommit: root,
        atCommit: c1,
        commitHeight: 2,
        createdAtMs: START_MS + 10,
        priorCheckpoint: null,
        declaration: null,
        subjects: {
          [REPO_PATH]: {
            digest: await sha256Hex(text),
            record: impossibleRemoval,
            everManaged: true,
          },
        },
      };
      await append(
        store,
        { [CHECKPOINT_PATH]: await signCheckpoint(payload, trusted.signer) },
        START_MS + 10,
      );
      expect(
        await withKeys(store, [trusted.publicKey]).verify(REPO),
      ).toMatchObject(
        refusedWith("checkpoint-corrupt", "authorityGeneration 0"),
      );
    }
  });
});
