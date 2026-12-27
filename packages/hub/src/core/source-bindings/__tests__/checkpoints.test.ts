import { describe, expect, test } from "bun:test";

import { sha256Hex } from "../digest.ts";
import { serializeOrgDefault } from "../mode-record.ts";
import { isRefusal } from "../refusals.ts";
import {
  createEd25519CheckpointSigner,
  encodeBase64Url,
  generateCheckpointKeyPair,
} from "../signing.ts";
import {
  ORG_DEFAULT_PATH,
  CHECKPOINT_PATH,
  registryPath,
} from "../subjects.ts";
import { appendFillerCommits, withKeys } from "./checkpoint-fixtures.ts";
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
  TRACKER,
  unmanagedRecordText,
} from "./fixtures.ts";

describe("verifiable checkpoints bound registry history with no lifetime commit cap", () => {
  test("a registry with more than 10,000 commits verifies and accepts changes", async () => {
    const { publicKey, signer } = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore({
      "README.md": "Source bindings.\n",
      [await registryPath(TRACKER)]: unmanagedRecordText(),
    });
    const clock = manualClock(START_MS);
    const bindings = withKeys(store, [publicKey], clock);

    // Activate REPO early (commit #2), then grow history past 10,000 commits with checkpoints.
    expect(
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject({ mode: "managed", authorityGeneration: 1 });

    await appendFillerCommits(store, 4_000, "filler-a", START_MS + 1);
    clock.advance(5_000);
    expect(await bindings.checkpoint({ signer })).toMatchObject({
      sequence: 1,
      commitHeight: 4_002,
      keyId: "owner-k1",
    });

    await appendFillerCommits(store, 4_000, "filler-b", START_MS + 10_000);
    clock.advance(10_000);
    expect(await bindings.checkpoint({ signer })).toMatchObject({
      sequence: 2,
      commitHeight: 8_003,
      keyId: "owner-k1",
    });

    await appendFillerCommits(store, 2_500, "filler-c", START_MS + 25_000);
    clock.advance(20_000);
    expect(await bindings.checkpoint({ signer })).toMatchObject({
      sequence: 3,
      commitHeight: 10_504,
      keyId: "owner-k1",
    });

    // Fresh reader verifies existing subject, absent subject, and tracker past 10,500 commits.
    const fresh = withKeys(store, [publicKey], clock);
    expect(await fresh.verify(REPO)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });
    expect(await fresh.verify(FORK)).toMatchObject({
      mode: "unmanaged",
      proof: "verified-absence",
    });

    // Accepts transfer on REPO, activation on FORK and TRACKER, and removal past 10,500 commits.
    clock.advance(1_000);
    expect(
      await fresh.transfer(REPO, {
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
    expect(
      await fresh.activate(FORK, { instanceId: "hub-b", unresolvedSends: 0 }),
    ).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
      authorityGeneration: 1,
    });
    expect(
      await fresh.activate(TRACKER, {
        instanceId: "hub-b",
        unresolvedSends: 0,
      }),
    ).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
      authorityGeneration: 1,
    });
    expect(
      await fresh.remove(REPO, {
        instanceId: "hub-b",
        expectedGeneration: 2,
        drainedRemoval: {
          authorizedBy: "owner-1",
          drainedAtMs: clock.nowMs(),
        },
        unresolvedSends: 0,
      }),
    ).toMatchObject({ mode: "unmanaged", authorityGeneration: 3 });
  });

  test("verification cost and deadline stay independent of total history length", async () => {
    const { publicKey, signer } = await generateCheckpointKeyPair("owner-k1");

    async function measure(fillerSegments: readonly number[]) {
      const store = await seededStore();
      const buildClock = manualClock(START_MS);
      const builder = withKeys(store, [publicKey], buildClock);
      await builder.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
      let t = START_MS + 1;
      for (let s = 0; s < fillerSegments.length; s += 1) {
        const count = fillerSegments[s] as number;
        await appendFillerCommits(store, count, `seg-${s}`, t);
        t += count + 10;
        buildClock.advance(count + 20);
        const cp = await builder.checkpoint({ signer });
        expect(isRefusal(cp)).toBe(false);
      }
      // Exactly 3 commits after the latest checkpoint in both short and long registries.
      await appendFillerCommits(store, 3, "tail", t);

      let reads = 0;
      const readClock = manualClock(t + 1_000);
      const counted = delegate(store, {
        protection: (b) => {
          reads += 1;
          readClock.advance(100);
          return store.protection(b);
        },
        readRef: (b) => {
          reads += 1;
          readClock.advance(100);
          return store.readRef(b);
        },
        readCommit: (oid) => {
          reads += 1;
          readClock.advance(100);
          return store.readCommit(oid);
        },
        readFile: (oid, path) => {
          reads += 1;
          readClock.advance(100);
          return store.readFile(oid, path);
        },
        listFiles: (oid) => {
          reads += 1;
          readClock.advance(100);
          return store.listFiles(oid);
        },
        isAncestor: (a, d) => {
          reads += 1;
          readClock.advance(100);
          return store.isAncestor(a, d);
        },
      });
      const startMs = readClock.nowMs();
      const result = await withKeys(counted, [publicKey], readClock).verify(
        REPO,
      );
      return { result, reads, elapsedMs: readClock.nowMs() - startMs };
    }

    const shortRun = await measure([8, 8]);
    const longRun = await measure([4_000, 4_000, 4_000]);

    expect(shortRun.result).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });
    expect(longRun.result).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });
    expect(longRun.reads).toBe(shortRun.reads);
    expect(longRun.elapsedMs).toBe(shortRun.elapsedMs);
    expect(longRun.elapsedMs).toBeLessThan(5_000);
  });

  test("an uncheckpointed segment past 10,000 commits still fails closed", async () => {
    const store = await seededStore();
    await appendFillerCommits(store, 10_005, "uncheckpointed", START_MS + 1);
    expect(await withKeys(store, []).verify(REPO)).toMatchObject(
      refused("history-unreadable"),
    );
  });

  test("reserves 100 commits for checkpoint recovery even without a signer", async () => {
    const store = await seededStore({
      [REPO_PATH]: unmanagedRecordText(),
      [await registryPath(TRACKER)]: unmanagedRecordText(),
    });
    const bindings = withKeys(store, []);
    const change = { instanceId: "hub-a", unresolvedSends: 0 };
    await appendFillerCommits(store, 9_898, "filler", START_MS);
    expect(await bindings.activate(REPO, change)).toMatchObject({
      mode: "managed",
    });
    const head = await store.readRef(BRANCH);
    expect(await bindings.activate(TRACKER, change)).toMatchObject(
      refused("checkpoint-required-soon:"),
    );
    expect(await store.readRef(BRANCH)).toBe(head);
  });

  test("a segment of exactly 10,000 commits verifies and takes a checkpoint, but no change that would close it for good", async () => {
    const { publicKey, signer } = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore({
      "README.md": "Source bindings.\n",
      [await registryPath(TRACKER)]: unmanagedRecordText(),
    });
    const clock = manualClock(START_MS);
    const bindings = withKeys(store, [publicKey], clock);
    const change = { instanceId: "hub-a", unresolvedSends: 0 };
    expect(await bindings.checkpoint({ signer })).toMatchObject({
      sequence: 1,
    });
    // The checkpoint's own commit is the first after the one it describes.
    const full = await appendFillerCommits(store, 9_999, "filler", START_MS);
    clock.advance(20_000);
    expect(await bindings.verify(REPO)).toMatchObject({
      proof: "verified-absence",
    });
    expect(await bindings.activate(REPO, change)).toMatchObject(
      refused("checkpoint-required"),
    );
    expect(await store.readRef(BRANCH)).toBe(full);
    expect(await bindings.checkpoint({ signer })).toMatchObject({
      sequence: 2,
    });
    expect(await bindings.activate(REPO, change)).toMatchObject({
      mode: "managed",
    });
  });

  test("checkpoint key rotation allows retiring the previous key once a newer checkpoint is signed", async () => {
    const k1 = await generateCheckpointKeyPair("owner-k1");
    const k2 = await generateCheckpointKeyPair("owner-k2");
    const store = await seededStore();
    const clock = manualClock(START_MS);

    const initial = withKeys(store, [k1.publicKey], clock);
    await initial.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
    clock.advance(10);
    expect(isRefusal(await initial.checkpoint({ signer: k1.signer }))).toBe(
      false,
    );

    clock.advance(10);
    const rotating = withKeys(store, [k1.publicKey, k2.publicKey], clock);
    expect(await rotating.checkpoint({ signer: k2.signer })).toMatchObject({
      sequence: 2,
      keyId: "owner-k2",
    });

    const rotated = withKeys(store, [k2.publicKey], clock);
    expect(await rotated.verify(REPO)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });

    // A new checkpoint signed by the retired key k1 is refused by a reader trusting only k2.
    clock.advance(10);
    const oldSigner = withKeys(store, [k1.publicKey, k2.publicKey], clock);
    expect(await oldSigner.checkpoint({ signer: k1.signer })).toMatchObject({
      sequence: 3,
      keyId: "owner-k1",
    });
    expect(await rotated.verify(REPO)).toMatchObject(
      refused("checkpoint-untrusted"),
    );

    // An externally managed Web Crypto Ed25519 private key works through createEd25519CheckpointSigner.
    const external = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const rawPub = new Uint8Array(
      await crypto.subtle.exportKey("raw", external.publicKey),
    );
    const k3 = { keyId: "owner-k3", publicKey: encodeBase64Url(rawPub) };
    const k3Signer = createEd25519CheckpointSigner(
      "owner-k3",
      external.privateKey,
    );
    clock.advance(10);
    expect(
      await withKeys(store, [k1.publicKey, k3], clock).checkpoint({
        signer: k3Signer,
      }),
    ).toMatchObject({ sequence: 4, keyId: "owner-k3" });
    expect(await withKeys(store, [k3], clock).verify(REPO)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });

    // Mutating the caller's checkpointKeys array after construction does not alter trusted keys.
    const mutableKeys = [{ ...k3 }];
    const isolated = withKeys(store, mutableKeys, clock);
    mutableKeys.pop();
    expect(await isolated.verify(REPO)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 1,
    });
  });

  test("org-default.json never-enrolled declaration holds across checkpoints and rejects deletion", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");
    const store = await seededStore();
    const clock = manualClock(START_MS);
    const decl1 = serializeOrgDefault({
      schemaVersion: 1,
      mode: "unmanaged",
      neverEnrolled: true,
      updatedAtMs: START_MS,
      priorDigest: null,
    });
    await append(store, { [ORG_DEFAULT_PATH]: decl1 }, START_MS);

    const bindings = withKeys(store, [trusted.publicKey], clock);
    clock.advance(10);
    expect(await bindings.checkpoint({ signer: trusted.signer })).toMatchObject(
      {
        sequence: 1,
        hasDeclaration: true,
        subjectCount: 0,
      },
    );
    expect(await bindings.verify(REPO)).toMatchObject({
      mode: "unmanaged",
      proof: "namespace-never-enrolled",
    });
    expect(
      await bindings.activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject(refused("namespace-never-enrolled"));

    const decl2 = serializeOrgDefault({
      schemaVersion: 1,
      mode: "unmanaged",
      neverEnrolled: true,
      updatedAtMs: START_MS + 20,
      priorDigest: await sha256Hex(decl1),
    });
    await append(store, { [ORG_DEFAULT_PATH]: decl2 }, START_MS + 20);
    expect(await bindings.verify(REPO)).toMatchObject({
      mode: "unmanaged",
      proof: "namespace-never-enrolled",
    });

    const head = (await store.readRef(BRANCH)) as string;
    const cpText = (await store.readFile(head, CHECKPOINT_PATH)) as string;
    const dropped = await store.forgeCommit({
      parents: [head],
      files: { "README.md": "Source bindings.\n", [CHECKPOINT_PATH]: cpText },
    });
    await store.updateRef(BRANCH, dropped, head);
    expect(
      await withKeys(store, [trusted.publicKey], clock).verify(REPO),
    ).toMatchObject(refused("history-disputed"));
  });

  test("concurrent checkpoint landing before readback settles activation cleanly, and contended checkpoints retry", async () => {
    const trusted = await generateCheckpointKeyPair("owner-k1");

    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      const cpService = withKeys(store, [trusted.publicKey], clock);
      let injected = false;
      const raced = delegate(store, {
        async updateRef(branch, next, expected) {
          const answer = await store.updateRef(branch, next, expected);
          if (answer === "updated" && !injected) {
            injected = true;
            await append(
              store,
              { "repos/concurrent.json": recordText() },
              START_MS + 1,
            );
            clock.advance(5);
            const cp = await cpService.checkpoint({ signer: trusted.signer });
            expect(isRefusal(cp)).toBe(false);
          }
          return answer;
        },
      });
      expect(
        await withKeys(raced, [trusted.publicKey], clock).activate(REPO, {
          instanceId: "hub-a",
          unresolvedSends: 0,
        }),
      ).toMatchObject({
        mode: "managed",
        pinnedInstanceId: "hub-a",
        authorityGeneration: 1,
      });
    }

    {
      const store = await seededStore();
      const clock = manualClock(START_MS);
      let calls = 0;
      const contendOnce = delegate(store, {
        async updateRef(branch, next, expected) {
          calls += 1;
          if (calls === 1) {
            await append(
              store,
              { "repos/other-1.json": recordText() },
              START_MS + 1,
            );
            clock.advance(2);
          }
          return store.updateRef(branch, next, expected);
        },
      });
      expect(
        await withKeys(contendOnce, [trusted.publicKey], clock).checkpoint({
          signer: trusted.signer,
        }),
      ).toMatchObject({ sequence: 1, subjectCount: 1 });
      expect(calls).toBe(2);

      let alwaysCalls = 0;
      const contendAlways = delegate(store, {
        async updateRef(branch, next, expected) {
          alwaysCalls += 1;
          await append(
            store,
            {
              [`repos/busy-${alwaysCalls}.json`]: recordText({
                updatedAtMs: START_MS + 10 + alwaysCalls,
              }),
            },
            START_MS + 10 + alwaysCalls,
          );
          clock.advance(20);
          return store.updateRef(branch, next, expected);
        },
      });
      expect(
        await withKeys(contendAlways, [trusted.publicKey], clock).checkpoint({
          signer: trusted.signer,
        }),
      ).toMatchObject(refused("registry-contended"));
      expect(alwaysCalls).toBe(3);
    }
  });
});
