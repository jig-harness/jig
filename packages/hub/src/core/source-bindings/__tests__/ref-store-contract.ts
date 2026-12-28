// Scope: the cases every implementation of the registry port must pass,
// written once and run unchanged by each one's own test. A case works on a
// branch nothing used before and only moves it forward, and reads the clock
// it is given, so the suite can also run against a live protected repository.
import { describe, expect, test } from "bun:test";
import type { VerifiedBinding } from "../binding.ts";
import type { GitRefStore } from "../git-ref-store.ts";
import { RegistryOperationError } from "../git-ref-store.ts";
import { isRefusal } from "../refusals.ts";
import type { RegistryLocation } from "../registry-location.ts";
import { createSourceBindings } from "../service.ts";
import { generateCheckpointKeyPair } from "../signing.ts";
import type { RepositorySubject } from "../subjects.ts";
import { racing, refused, unmanagedRecordText } from "./fixtures.ts";

/** A registry opened for one case. */
interface OpenedRegistry {
  store: GitRefStore;
  /** Its branch does not exist yet, and is protected as the case asked. */
  location: RegistryLocation;
  nowMs: () => number;
}

type OpenRegistry = (options: {
  protected: boolean;
}) => Promise<OpenedRegistry>;

const README = "Source bindings.\n";
/** Text a careless transport would change: two-byte and four-byte characters, a tab and no final newline. */
const EXACT = 'Zażółć 🔒\n\t{"a":1}\n\nlast line';

/** The service over an opened registry, as one entry point holds it. */
const bindings = (registry: OpenedRegistry, store = registry.store) =>
  createSourceBindings({
    store,
    location: registry.location,
    nowMs: registry.nowMs,
  });

/** A repository of the registry's namespace. */
const repository = (
  registry: OpenedRegistry,
  repoId: string,
): RepositorySubject => ({
  kind: "repository",
  forgeId: registry.location.forgeId,
  ownerId: registry.location.ownerId,
  repoId,
});

function child(
  registry: OpenedRegistry,
  parent: string | null,
  files: Record<string, string>,
): Promise<string> {
  return registry.store.writeCommit({
    parent,
    files,
    message: `contract case ${crypto.randomUUID()}`,
    timeMs: registry.nowMs(),
  });
}

/** An opened registry whose branch holds one commit with a README. */
async function started(
  open: OpenRegistry,
): Promise<OpenedRegistry & { branch: string; root: string }> {
  const registry = await open({ protected: true });
  const { branch } = registry.location;
  const root = await child(registry, null, { "README.md": README });
  expect(await registry.store.updateRef(branch, root, null)).toBe("updated");
  return { ...registry, branch, root };
}

/** Start an owner-authorized lifecycle with records for the two repositories it uses. */
async function provisioned(open: OpenRegistry) {
  const registry = await started(open);
  const initial = unmanagedRecordText({ updatedAtMs: registry.nowMs() });
  const head = await child(registry, registry.root, {
    "repos/1001.json": initial,
    "repos/2002.json": initial,
  });
  expect(
    await registry.store.updateRef(registry.branch, head, registry.root),
  ).toBe("updated");
  return registry;
}

export function gitRefStoreContract(name: string, open: OpenRegistry): void {
  describe(`${name}: the registry port's contract`, () => {
    test("protection reports both rules where they are in force and neither where they are not", async () => {
      const guarded = await open({ protected: true });
      expect(await guarded.store.protection(guarded.location.branch)).toEqual({
        nonFastForwardBlocked: true,
        deletionBlocked: true,
      });
      const open_ = await open({ protected: false });
      expect(await open_.store.protection(open_.location.branch)).toEqual({
        nonFastForwardBlocked: false,
        deletionBlocked: false,
      });
    });

    test("an absent branch reads as null and is created only while it is absent", async () => {
      const registry = await open({ protected: true });
      const { store, location } = registry;
      expect(await store.readRef(location.branch)).toBeNull();
      const first = await child(registry, null, { "README.md": README });
      const second = await child(registry, null, { "README.md": EXACT });
      expect(await store.updateRef(location.branch, first, null)).toBe(
        "updated",
      );
      expect(await store.updateRef(location.branch, second, null)).toBe(
        "conflict",
      );
      expect(await store.readRef(location.branch)).toBe(first);
    });

    test("an update from a commit the branch no longer holds is refused, even when every move is a fast-forward", async () => {
      const registry = await started(open);
      const { store, branch, root } = registry;
      const next = await child(registry, root, { "a.json": "{}\n" });
      const last = await child(registry, next, { "b.json": "{}\n" });
      expect(await store.updateRef(branch, next, root)).toBe("updated");
      expect(await store.updateRef(branch, last, root)).toBe("conflict");
      expect(await store.readRef(branch)).toBe(next);
      expect(await store.updateRef(branch, last, next)).toBe("updated");
      expect(await store.readRef(branch)).toBe(last);
    });

    test("of two updates from the same commit exactly one lands", async () => {
      const registry = await started(open);
      const { store, branch, root } = registry;
      const rivals = await Promise.all([
        child(registry, root, { "rival.json": "1\n" }),
        child(registry, root, { "rival.json": "2\n" }),
      ]);
      const answers = await Promise.all(
        rivals.map((oid) => store.updateRef(branch, oid, root)),
      );
      expect([...answers].sort()).toEqual(["conflict", "updated"]);
      expect(await store.readRef(branch)).toBe(
        rivals[answers.indexOf("updated")] as string,
      );
    });

    test("a commit names its parent, replaces or adds its files and keeps the others", async () => {
      const registry = await started(open);
      const { store, root } = registry;
      const added = await child(registry, root, {
        "repos/1001.json": "one\n",
        "repos/2002.json": "two\n",
      });
      const replaced = await child(registry, added, {
        "repos/1001.json": EXACT,
      });
      expect(await store.readCommit(root)).toEqual({ parents: [] });
      expect(await store.readCommit(replaced)).toEqual({ parents: [added] });
      const read = (path: string) =>
        Promise.all(
          [root, added, replaced].map((oid) => store.readFile(oid, path)),
        );
      expect(await read("repos/1001.json")).toEqual([null, "one\n", EXACT]);
      expect(await read("repos/2002.json")).toEqual([null, "two\n", "two\n"]);
      expect(await read("README.md")).toEqual([README, README, README]);
    });

    test("a commit that cannot be read is an error, never a missing file", async () => {
      const { store, root } = await started(open);
      const missing = "1".repeat(root.length);
      await expect(store.readCommit(missing)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
      await expect(store.readFile(missing, "README.md")).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
    });

    test("a commit lists the records it holds, and one that cannot be read lists nothing", async () => {
      const registry = await started(open);
      const { store, root } = registry;
      const first = await child(registry, root, { "repos/1001.json": "1\n" });
      const next = await child(registry, first, {
        "repos/2002.json": "2\n",
        "trackers/a.json": "a\n",
      });
      expect(await store.listFiles(root)).toEqual(["README.md"]);
      expect(await store.listFiles(next)).toEqual([
        "README.md",
        "repos/1001.json",
        "repos/2002.json",
        "trackers/a.json",
      ]);
      expect(await store.listFiles(first)).toEqual([
        "README.md",
        "repos/1001.json",
      ]);
      await expect(
        store.listFiles("1".repeat(root.length)),
      ).rejects.toBeInstanceOf(RegistryOperationError);
    });

    test("a commit descends from each commit before it on its chain and from no other", async () => {
      const registry = await started(open);
      const { store, root } = registry;
      const next = await child(registry, root, { "a.json": "1\n" });
      const last = await child(registry, next, { "a.json": "2\n" });
      const aside = await child(registry, root, { "a.json": "3\n" });
      const descends = (from: string, to: string) => store.isAncestor(from, to);
      expect(await descends(root, last)).toBe(true);
      expect(await descends(next, last)).toBe(true);
      expect(await descends(last, last)).toBe(true);
      expect(await descends(last, root)).toBe(false);
      expect(await descends(aside, last)).toBe(false);
      const missing = "1".repeat(root.length);
      expect(await descends(missing, last)).toBe(false);
      await expect(descends(root, missing)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
    });

    test("a checkpoint is written, verified by a new reader and carries on over later changes", async () => {
      const registry = await provisioned(open);
      const { signer, publicKey } = await generateCheckpointKeyPair("owner-k1");
      const reader = () =>
        createSourceBindings({
          store: registry.store,
          location: registry.location,
          nowMs: registry.nowMs,
          checkpointKeys: [publicKey],
        });
      const early = reader();
      const change = { instanceId: "hub-a", unresolvedSends: 0 };
      const managed = { mode: "managed", pinnedInstanceId: "hub-a" };
      const [first, second] = [
        repository(registry, "1001"),
        repository(registry, "2002"),
      ];
      expect(await early.activate(first, change)).toMatchObject(managed);
      for (const sequence of [1, 2]) {
        expect(await reader().checkpoint({ signer })).toMatchObject({
          sequence,
          keyId: "owner-k1",
        });
        expect(await reader().verify(first)).toMatchObject(managed);
        expect(await reader().verify(second)).toMatchObject(
          sequence === 1 ? { proof: "explicit-record" } : managed,
        );
        if (sequence === 1)
          expect(await reader().activate(second, change)).toMatchObject(
            managed,
          );
      }
      // One that last looked before either checkpoint sees the same branch.
      expect(await early.verify(second)).toMatchObject(managed);
      // One that trusts no checkpoint authority refuses the registry.
      expect(await bindings(registry).verify(first)).toMatchObject(
        refused("checkpoint-untrusted"),
      );
    });

    test("an unprotected registry refuses an activation and keeps its head", async () => {
      const registry = await open({ protected: false });
      const { store, location } = registry;
      const root = await child(registry, null, { "README.md": README });
      expect(await store.updateRef(location.branch, root, null)).toBe(
        "updated",
      );
      expect(
        await bindings(registry).activate(repository(registry, "1001"), {
          instanceId: "hub-a",
          unresolvedSends: 0,
        }),
      ).toMatchObject(refused("registry-unprotected"));
      expect(await store.readRef(location.branch)).toBe(root);
    });

    test("an activation, a transfer and a drained removal each read back", async () => {
      const registry = await provisioned(open);
      const subject = repository(registry, "1001");
      const idle = { unresolvedSends: 0 };
      const verified = () => bindings(registry).verify(subject);
      expect(await verified()).toMatchObject({ proof: "explicit-record" });
      await bindings(registry).activate(subject, {
        instanceId: "hub-a",
        ...idle,
      });
      expect(await verified()).toMatchObject({
        mode: "managed",
        pinnedInstanceId: "hub-a",
        authorityGeneration: 1,
      });
      await bindings(registry).transfer(subject, {
        fromInstanceId: "hub-a",
        toInstanceId: "hub-b",
        expectedGeneration: 1,
        drained: true,
        ...idle,
      });
      expect(await verified()).toMatchObject({
        mode: "managed",
        pinnedInstanceId: "hub-b",
        authorityGeneration: 2,
      });
      await bindings(registry).remove(subject, {
        instanceId: "hub-b",
        expectedGeneration: 2,
        drainedRemoval: {
          authorizedBy: "example-owner",
          drainedAtMs: registry.nowMs(),
        },
        ...idle,
      });
      expect(await verified()).toMatchObject({
        mode: "unmanaged",
        proof: "explicit-record",
        authorityGeneration: 3,
      });
    });

    test("of two first activations from the same record exactly one wins, and the loser observes it", async () => {
      const registry = await provisioned(open);
      const subject = repository(registry, "1001");
      const gated = racing(registry.store, 2);
      const results = await Promise.all(
        ["hub-a", "hub-b"].map((instanceId) =>
          bindings(registry, gated).activate(subject, {
            instanceId,
            unresolvedSends: 0,
          }),
        ),
      );
      const [winner, ...others] = results.filter(
        (result): result is VerifiedBinding => !isRefusal(result),
      );
      expect(others).toEqual([]);
      if (winner?.mode !== "managed")
        throw new Error(`no contender won: ${JSON.stringify(results)}`);
      expect(results.filter(isRefusal)).toEqual([
        expect.objectContaining({
          ...refused("lost-activation", 409),
          observed: expect.objectContaining({
            pinnedInstanceId: winner.pinnedInstanceId,
            authorityGeneration: 1,
          }),
        }),
      ]);
      expect(await bindings(registry).verify(subject)).toMatchObject({
        mode: "managed",
        pinnedInstanceId: winner.pinnedInstanceId,
      });
    });
  });
}
