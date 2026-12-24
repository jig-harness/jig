// Scope: the GitHub source-binding adapter over the governed transport and a
// fake GitHub: the registry port's contract, how many requests a long history
// takes, and the conditional update when its answer is lost, is an error, or
// comes while others write.
import { describe, expect, spyOn, test } from "bun:test";
import {
  recordText,
  refused,
  service,
  unmanagedRecordText,
} from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { gitRefStoreContract } from "../../../packages/hub/src/core/source-bindings/__tests__/ref-store-contract.ts";
import { sha256Hex } from "../../../packages/hub/src/core/source-bindings/digest.ts";
import {
  type GitRefStore,
  RegistryDeniedError,
  RegistryOperationError,
  TransientRegistryError,
} from "../../../packages/hub/src/core/source-bindings/git-ref-store.ts";
import { createSourceBindings } from "../../../packages/hub/src/core/source-bindings/service.ts";
import { generateCheckpointKeyPair } from "../../../packages/hub/src/core/source-bindings/signing.ts";
import {
  CHECKPOINT_PATH,
  type RepositorySubject,
} from "../../../packages/hub/src/core/source-bindings/subjects.ts";
import {
  attested,
  type GitHubRegistry,
  githubRegistry,
  LOCATION,
  refuseUnknownRequests,
  seed,
} from "./github-registry.ts";

refuseUnknownRequests();

test("the store refuses a registry on another forge before sending a request", () => {
  const { store, fake } = githubRegistry();
  const location = { ...LOCATION, forgeId: "forge.example" };
  expect(() => store({ registry: { location } })).toThrow(
    RegistryOperationError,
  );
  expect(fake.requests).toEqual([]);
});

gitRefStoreContract(
  "the GitHub registry as its administrator",
  async (options) => {
    const { store, clock } = githubRegistry(options);
    return { store: store(), location: LOCATION, nowMs: clock.nowMs };
  },
);

// GitHub shows a writer no bypass list, so the attestation stands in for it.
gitRefStoreContract("the GitHub registry as a writer", async (options) => {
  const registry = githubRegistry(options);
  return {
    store: registry.store({ as: "writer", attestations: attested(registry) }),
    location: LOCATION,
    nowMs: registry.clock.nowMs,
  };
});

const SUBJECT: RepositorySubject = {
  kind: "repository",
  forgeId: LOCATION.forgeId,
  ownerId: LOCATION.ownerId,
  repoId: "1001",
};
const OTHER: RepositorySubject = { ...SUBJECT, repoId: "2002" };
const ACTIVATION = { instanceId: "hub-a", unresolvedSends: 0 };
const README = { "README.md": "Source bindings.\n" };

const bindings = (
  { clock }: Pick<GitHubRegistry, "clock">,
  store: GitRefStore,
) => service(store, clock, LOCATION);

/** `count` commits of a registry where `SUBJECT` is managed from the second on, and other records change after it. */
const longHistory = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    ...README,
    ...(index === 0 ? {} : { "repos/1001.json": recordText() }),
    "repos/9009.json": `${index}\n`,
  }));

describe("reading the history", () => {
  test("resolving a ref in the fake GitHub does not load its commit tree", async () => {
    const registry = githubRegistry();
    const [oid] = seed(registry.repository, longHistory(1)) as [string];
    const tree = spyOn(registry.repository, "tree");
    try {
      expect(await registry.store().readRef(LOCATION.branch)).toBe(oid);
      expect(tree).not.toHaveBeenCalled();
    } finally {
      tree.mockRestore();
    }
  });

  test("a verification over hundreds of commits sends requests per page of them, not per commit", async () => {
    const registry = githubRegistry();
    seed(registry.repository, longHistory(350));
    const store = registry.store({ as: "admin" });
    expect(await bindings(registry, store).verify(SUBJECT)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
    });
    const counts = Object.groupBy(registry.fake.operations(), (name) => name);
    expect(
      Object.fromEntries(
        Object.entries(counts).map(([name, all]) => [name, all?.length]),
      ),
    ).toEqual({
      // Its identity, and the rules on the branch between two readings of their one ruleset.
      JigRegistryIdentity: 1,
      "GET repos/example-owner/.jig-hub-authority/rules/branches/main": 2,
      "GET repos/example-owner/.jig-hub-authority/rulesets/70": 2,
      JigRegistryRef: 1,
      // 350 commits in pages of 100.
      JigRegistryHistory: 4,
      // The head's checkpoint, which it lacks; then 350 commits in queries of 25,
      // the checkpoint and the declaration together, and then the record.
      JigRegistryFiles: 29,
      // No checkpoint and no declaration in any commit, and no record in the first.
      JigRegistryAbsence: 3,
    });
  });

  test("a later verification reads only what is new, and the branch and its protection again", async () => {
    const registry = githubRegistry();
    const oids = seed(registry.repository, longHistory(120));
    const store = registry.store();
    const first = bindings(registry, store);
    expect(await first.verify(SUBJECT)).toMatchObject({ mode: "managed" });
    seed(
      registry.repository,
      [{ ...README, "repos/1001.json": recordText() }],
      oids.at(-1) as string,
    );
    registry.fake.requests.length = 0;
    expect(await first.verify(SUBJECT)).toMatchObject({ mode: "managed" });
    expect(registry.fake.operations().sort()).toEqual([
      "GET repos/example-owner/.jig-hub-authority/rules/branches/main",
      "GET repos/example-owner/.jig-hub-authority/rules/branches/main",
      "GET repos/example-owner/.jig-hub-authority/rulesets/70",
      "GET repos/example-owner/.jig-hub-authority/rulesets/70",
      "JigRegistryAbsence",
      "JigRegistryAbsence",
      "JigRegistryFiles",
      "JigRegistryFiles",
      "JigRegistryHistory",
      "JigRegistryIdentity",
      "JigRegistryRef",
    ]);
    // Protection that ended after the first verification is seen at once.
    registry.repository.editRuleset(70, { enforcement: "disabled" });
    expect(await first.verify(SUBJECT)).toMatchObject(
      refused("registry-unprotected"),
    );
  });

  test("a cold verification with a dozen 500 ms GitHub reads succeeds without extra requests", async () => {
    const registry = githubRegistry();
    seed(registry.repository, longHistory(3));
    registry.fake.hook = (_request, serve) => {
      registry.clock.advance(500);
      return serve();
    };
    const reader = bindings(registry, registry.store());
    expect(await reader.verify(SUBJECT)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
    });
    expect(registry.fake.requests).toHaveLength(13);
    // Warm re-verification with unchanged head costs only protection + ref.
    registry.fake.requests.length = 0;
    expect(await reader.verify(SUBJECT)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
    });
    expect(registry.fake.requests).toHaveLength(6);
  });

  test("a history too long for one pass is refused, and the next pass goes on from what was read", async () => {
    const registry = githubRegistry();
    seed(registry.repository, longHistory(450));
    registry.fake.hook = (request, serve) => {
      if (request.operation === "JigRegistryHistory")
        registry.clock.advance(3_500);
      return serve();
    };
    const reader = bindings(registry, registry.store());
    expect(await reader.verify(SUBJECT)).toMatchObject(
      refused("deadline-passed"),
    );
    expect(await reader.verify(SUBJECT)).toMatchObject({ mode: "managed" });
  });

  test("a branch rewritten between two verifications is seen, although its old commits are still held", async () => {
    const registry = githubRegistry();
    const oids = seed(registry.repository, longHistory(3));
    const reader = bindings(registry, registry.store());
    expect(await reader.verify(SUBJECT)).toMatchObject({ mode: "managed" });
    registry.repository.refs.set("refs/heads/main", oids[0] as string);
    expect(await reader.verify(SUBJECT)).toMatchObject(
      refused("history-rewritten"),
    );
  });

  test("a merge commit names both its parents, and one with more than two is not read in part", async () => {
    const { repository, store } = githubRegistry();
    const [root, left] = seed(repository, longHistory(2)) as [string, string];
    const tree = repository.commit(root)?.tree as string;
    const commit = (parents: string[]) =>
      repository.addCommit({ tree, parents, message: "merge", signature: 0 });
    const right = commit([root]);
    expect(await store().readCommit(commit([left, right]))).toEqual({
      parents: [left, right],
    });
    await expect(
      store().readCommit(commit([left, right, root])),
    ).rejects.toBeInstanceOf(RegistryOperationError);
  });
});

describe("a registry with checkpoints", () => {
  const { branch } = LOCATION;
  const count = (registry: GitHubRegistry, name: string) =>
    registry.fake.operations().filter((operation) => operation === name).length;

  test("ancestry takes as many requests over 1,000 commits as over 300, and sees a merge between", async () => {
    const registry = githubRegistry();
    const oids = seed(registry.repository, longHistory(1_200));
    const [root, near, last] = [oids[0], oids[899], oids[1_199]] as string[];
    const requests = async (from: string | undefined, expected: boolean) => {
      registry.fake.requests.length = 0;
      const answer = registry.store().isAncestor(String(from), last as string);
      expect(await answer).toBe(expected);
      return registry.fake.operations();
    };
    const far = await requests(root, true);
    expect(far).toEqual([
      "JigRegistryHistory",
      "JigRegistryCounts",
      "JigRegistryCommitAt",
    ]);
    expect(await requests(near, true)).toEqual(far);

    // The same way, with a commit the root lacks merged in half-way.
    const { repository } = registry;
    const tree = repository.commit(String(root))?.tree as string;
    const commit = (parents: string[]) =>
      repository.addCommit({ tree, parents, message: "aside", signature: 0 });
    const merge = commit([String(oids[500]), commit([String(root)])]);
    const tips = seed(repository, longHistory(150), merge);
    const store = registry.store();
    expect(await store.isAncestor(merge, tips.at(-1) as string)).toBe(true);
    expect(
      await registry.store().isAncestor(String(root), tips.at(-1) as string),
    ).toBe(false);
  });

  test("a listing refuses what is no regular file where the registry keeps its state, and leaves the rest out", async () => {
    const odd = { mode: "120000", text: "../README.md" };
    const submodule = { mode: "160000", text: "", submodule: true };
    const { repository, store } = githubRegistry();
    const oids = seed(repository, [
      { ...README, "link.md": odd, "docs/deep/a.md": "a\n" },
      { ...README, "repos/1001.json": odd },
      { ...README, "repos/1001.json": submodule },
      { ...README, "repos/nested/1001.json": "{}\n" },
      { ...README, repos: "a file\n" },
      { ...README, trackers: submodule },
      { ...README, "checkpoint.json": odd },
      { ...README, "checkpoint-part-1.txt": odd },
    ]);
    const [fine, ...refusals] = oids as [string, ...string[]];
    expect(await store().listFiles(fine)).toEqual(["README.md"]);
    for (const oid of refusals)
      await expect(store().listFiles(oid)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
  });

  test.each([
    { middle: README, problem: "was deleted at commit" },
    {
      middle: { "repos/1001.json": recordText({ pinnedInstanceId: "hub-b" }) },
      problem: "does not carry the digest of the version before it",
    },
  ])(
    "checkpoint writing refuses a restored record that $problem",
    async ({ middle, problem }) => {
      const registry = githubRegistry();
      const { signer, publicKey } = await generateCheckpointKeyPair("owner-k1");
      const original = { "repos/1001.json": recordText() };
      const head = seed(registry.repository, [original, middle, original]).at(
        -1,
      );
      const result = await createSourceBindings({
        store: registry.store(),
        location: LOCATION,
        nowMs: registry.clock.nowMs,
        checkpointKeys: [publicKey],
      }).checkpoint({ signer });

      expect(result).toMatchObject(refused("history-disputed:"));
      expect(result).toHaveProperty("reason", expect.stringContaining(problem));
      expect(registry.repository.refs.get("refs/heads/main")).toBe(head);
    },
  );

  test("a cold checkpoint lists a long 5,000-subject segment within a request budget", async () => {
    const registry = githubRegistry();
    const { signer, publicKey } = await generateCheckpointKeyPair("owner-k1");
    const records = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, i) => [
        `repos/${1001 + i}.json`,
        recordText({ pinnedInstanceId: `hub-${i}` }),
      ]),
    );
    const [root] = seed(registry.repository, [records]) as [string];
    const commit = registry.repository.commit(root);
    if (commit === undefined) throw new Error("Missing root commit");
    let head = root;
    // The full segment exceeds the adapter's 500,000-path listing cache.
    for (let i = 1; i < 125; i += 1) {
      head = registry.repository.addCommit({
        tree: commit.tree,
        parents: [head],
        message: `Unchanged registry ${i}`,
        signature: null,
      });
    }
    registry.repository.refs.set("refs/heads/main", head);

    const open = () =>
      createSourceBindings({
        store: registry.store(),
        location: LOCATION,
        nowMs: registry.clock.nowMs,
        checkpointKeys: [publicKey],
      });
    const before = await open().verify(SUBJECT);
    expect(before).toMatchObject({
      head,
      mode: "managed",
      pinnedInstanceId: "hub-0",
    });

    // Five 25-commit pages, with room for reads at checkpoint boundaries.
    const listingBudget = 10;
    let listingCalls = 0;
    registry.fake.hook = (request, serve) => {
      if (
        request.operation !== "JigRegistryListings" ||
        ++listingCalls <= listingBudget
      )
        return serve();
      return new Response(
        '{"errors":[{"message":"simulated primary rate limit"}]}',
        { headers: { "x-ratelimit-remaining": "0" } },
      );
    };
    const checkpoint = await open().checkpoint({ signer });
    expect(checkpoint).toMatchObject({ subjectCount: 5_000, atCommit: head });
    expect(listingCalls).toBeLessThanOrEqual(listingBudget);
    if (!("commitOid" in checkpoint)) throw new Error(checkpoint.reason);
    registry.fake.hook = null;
    expect(await open().verify(SUBJECT)).toEqual({
      ...before,
      head: checkpoint.commitOid,
    });
  }, 30_000);

  test("checkpoints 5,000 subjects and preserves the verified binding", async () => {
    const registry = githubRegistry();
    const { signer, publicKey } = await generateCheckpointKeyPair("owner-k1");
    const open = () =>
      createSourceBindings({
        store: registry.store(),
        location: LOCATION,
        nowMs: registry.clock.nowMs,
        checkpointKeys: [publicKey],
      });
    const records = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, i) => [
        `repos/${1001 + i}.json`,
        recordText({
          pinnedInstanceId:
            i === 0 || 1001 + i === Number(OTHER.repoId) ? "hub-é" : `hub-${i}`,
        }),
      ]),
    );
    const [root] = seed(registry.repository, [records]) as [string];
    const before = await bindings(registry, registry.store()).verify(SUBJECT);
    expect(before).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-é",
    });
    // A cold writer shares GitHub's hourly request quota with other work.
    let writerCalls = 0;
    let subjectCalls = 0;
    registry.fake.hook = (request, serve) => {
      if (request.operation !== null) {
        writerCalls += 1;
        if (writerCalls > 5_000)
          return new Response(
            '{"errors":[{"message":"simulated primary rate limit"}]}',
            {
              headers: { "x-ratelimit-remaining": "0" },
            },
          );
      }
      // Each wave of eight parallel queries takes 1 s on the transport clock.
      if (
        request.operation === "JigRegistrySubjectBlobs" &&
        subjectCalls++ % 8 === 0
      )
        registry.clock.advance(1_000);
      return serve();
    };
    const first = await open().checkpoint({ signer, deadlineMs: 60_000 });
    expect(first).toMatchObject({ subjectCount: 5_000 });
    expect(writerCalls).toBeLessThanOrEqual(200);
    if (!("commitOid" in first)) throw new Error(first.reason);
    expect(await open().verify(SUBJECT)).toEqual({
      ...before,
      head: first.commitOid,
      verifiedAtMs: registry.clock.nowMs(),
    });

    registry.clock.advance(1);
    expect(
      await open().transfer(OTHER, {
        fromInstanceId: "hub-é",
        toInstanceId: "hub-b",
        drained: true,
        expectedGeneration: 1,
        unresolvedSends: 0,
      }),
    ).toMatchObject({ pinnedInstanceId: "hub-b", authorityGeneration: 2 });

    // Superseding a split checkpoint must verify the old manifest and its parts.
    writerCalls = 0;
    const second = await open().checkpoint({ signer, deadlineMs: 60_000 });
    expect(second).toMatchObject({ sequence: 2, subjectCount: 5_000 });
    expect(writerCalls).toBeLessThanOrEqual(200);
    registry.fake.hook = null;
    if (!("commitOid" in second)) throw new Error(second.reason);
    expect(await open().verify(SUBJECT)).toEqual({
      ...before,
      head: second.commitOid,
      verifiedAtMs: registry.clock.nowMs(),
    });

    expect(await open().verify(OTHER)).toMatchObject({
      pinnedInstanceId: "hub-b",
      authorityGeneration: 2,
    });

    const store = registry.store();
    const one = "checkpoint-part-1.txt";
    const two = "checkpoint-part-2.txt";
    const firstPart = (await store.readFile(first.commitOid, one)) as string;
    const secondPart = (await store.readFile(first.commitOid, two)) as string;
    const tree = registry.repository.tree(
      registry.repository.commit(first.commitOid)?.tree as string,
    );
    const files = Object.fromEntries(tree ?? []);
    const { [one]: _missing, ...missing } = files;
    const replaced = (await store.readFile(second.commitOid, one)) as string;
    expect(replaced).not.toBe(firstPart);
    const damaged = [
      missing,
      { ...files, [one]: secondPart, [two]: firstPart },
      { ...files, [one]: replaced },
      { ...files, [one]: firstPart.replace("hub-é", "hub-ø") },
    ];
    for (const bad of damaged) {
      seed(registry.repository, [bad], root);
      expect(await open().verify(SUBJECT)).toMatchObject(
        refused("checkpoint-corrupt:"),
      );
    }

    // Replacing the unsigned manifest with one that matches the altered
    // parts still cannot make the altered payload verify.
    const manifest = JSON.parse(files[CHECKPOINT_PATH]?.text ?? "") as {
      parts: string[];
    };
    const tampered = firstPart.replace("hub-é", "hub-ø");
    manifest.parts[0] = await sha256Hex(tampered);
    seed(
      registry.repository,
      [
        {
          ...files,
          [one]: tampered,
          [CHECKPOINT_PATH]: `${JSON.stringify(manifest)}\n`,
        },
      ],
      root,
    );
    expect(await open().verify(SUBJECT)).toMatchObject(
      refused("checkpoint-untrusted:"),
    );

    // Restoring intact parts at the head must not conceal an intervening deletion.
    seed(registry.repository, [missing, files], first.commitOid);
    expect(await open().verify(SUBJECT)).toMatchObject(
      refused("checkpoint-disputed:"),
    );
  }, 30_000);

  test("cold verification batches file queries and reads part blobs together", async () => {
    const registry = githubRegistry();
    const { signer, publicKey } = await generateCheckpointKeyPair("owner-k1");
    const open = () =>
      createSourceBindings({
        store: registry.store(),
        location: LOCATION,
        nowMs: registry.clock.nowMs,
        checkpointKeys: [publicKey],
      });
    const pinnedInstanceId = "\u0800".repeat(256);
    seed(registry.repository, [
      Object.fromEntries(
        Array.from({ length: 5_000 }, (_, i) => [
          `repos/${1001 + i}.json`,
          recordText({ pinnedInstanceId }),
        ]),
      ),
    ]);
    const before = await open().verify(SUBJECT);
    expect(before).toMatchObject({ mode: "managed", pinnedInstanceId });
    const checkpoint = await open().checkpoint({ signer });
    if (!("commitOid" in checkpoint)) throw new Error(checkpoint.reason);
    const manifest = await registry
      .store()
      .readFile(checkpoint.commitOid, CHECKPOINT_PATH);
    const { parts } = JSON.parse(manifest ?? "") as { parts: string[] };
    expect(parts.length).toBeGreaterThan(6);
    const commit = registry.repository.commit(checkpoint.commitOid);
    if (commit === undefined) throw new Error("Missing checkpoint commit");
    let head = checkpoint.commitOid;
    for (let i = 0; i < 400; i += 1) {
      head = registry.repository.addCommit({
        tree: commit.tree,
        parents: [head],
        message: `Unchanged registry ${i}`,
        signature: null,
      });
    }
    registry.repository.refs.set("refs/heads/main", head);

    // Each content read waits until no other is about to start, so the
    // largest number waiting at once is how many were sent together.
    let waiting = 0;
    let together = 0;
    let filesInFlight = 0;
    let peakFiles = 0;
    registry.fake.hook = async (request, serve) => {
      if (request.operation === "JigRegistryFiles") {
        const active = ++filesInFlight;
        peakFiles = Math.max(peakFiles, active);
        try {
          await Bun.sleep(5);
          return active > 100
            ? new Response('{"message":"simulated secondary rate limit"}', {
                status: 429,
                headers: { "retry-after": "60" },
              })
            : serve();
        } finally {
          filesInFlight -= 1;
        }
      }
      if (request.operation !== "JigRegistryBlob") return serve();
      together = Math.max(together, ++waiting);
      await new Promise((resolve) => setTimeout(resolve, 1));
      waiting -= 1;
      return serve();
    };
    registry.fake.requests.length = 0;
    expect(await open().verify(SUBJECT)).toEqual({ ...before, head });
    expect(peakFiles).toBeLessThanOrEqual(25);
    expect(count(registry, "JigRegistryFiles")).toBeLessThanOrEqual(75);
    // The manifest is read first; every part after it, at once.
    expect(count(registry, "JigRegistryBlob")).toBe(parts.length + 1);
    expect(together).toBe(parts.length);
  }, 30_000);

  test("a checkpoint's text is read once, however many commits follow it", async () => {
    const registry = githubRegistry();
    const { signer, publicKey } = await generateCheckpointKeyPair("owner-k1");
    const open = () =>
      createSourceBindings({
        store: registry.store(),
        location: LOCATION,
        nowMs: registry.clock.nowMs,
        checkpointKeys: [publicKey],
      });
    seed(registry.repository, [
      { ...README, "repos/1001.json": unmanagedRecordText() },
    ]);
    expect(await open().activate(SUBJECT, ACTIVATION)).toMatchObject({
      mode: "managed",
    });
    registry.clock.advance(1_000);
    const { commitOid } = (await open().checkpoint({ signer })) as {
      commitOid: string;
    };
    const held = registry.repository.tree(
      registry.repository.commit(commitOid)?.tree as string,
    );
    seed(
      registry.repository,
      Array.from({ length: 120 }, (_, i) => ({
        ...Object.fromEntries(held ?? []),
        "notes.md": `${i}\n`,
      })),
      commitOid,
    );
    registry.fake.requests.length = 0;
    expect(await open().verify(SUBJECT)).toMatchObject({ mode: "managed" });
    expect(count(registry, "JigRegistryBlob")).toBe(1);
  });

  test("a file GitHub would not give back whole is refused before anything is written", async () => {
    const registry = githubRegistry();
    const [head] = seed(registry.repository, [README]) as [string];
    await expect(
      registry.store().writeCommit({
        parent: head,
        files: { "checkpoint.json": "é".repeat(250_001) },
        message: "a checkpoint",
        timeMs: 0,
      }),
    ).rejects.toBeInstanceOf(RegistryOperationError);
    expect(registry.fake.requests).toEqual([]);
    expect(registry.repository.refs.get(`refs/heads/${branch}`)).toBe(head);
  });
});

test("GitHub cannot prove verified absence without complete transfer history", async () => {
  const registry = githubRegistry();
  seed(registry.repository, [README]);
  expect(
    await bindings(registry, registry.store()).verify(SUBJECT),
  ).toMatchObject(refused("transfer-history-unverified"));
  expect(registry.fake.operations()).toContain("GET repositories/1001");
  expect(
    registry.fake
      .operations()
      .some((operation) => operation.endsWith("/transfers")),
  ).toBe(false);
});

test("a repository ID lookup with a different owner refuses", async () => {
  const registry = githubRegistry();
  seed(registry.repository, [README]);
  registry.fake.hook = (request, serve) =>
    request.route === "repositories/1001"
      ? Response.json({
          id: 1001,
          owner: { id: 8000 },
          full_name: "example-owner/subject-1001",
        })
      : serve();
  expect(
    await bindings(registry, registry.store()).verify(SUBJECT),
  ).toMatchObject({
    ...refused("history-unreadable"),
    reason: expect.stringMatching(
      /^history-unreadable: .* has owner 8000, expected 9001/,
    ),
  });
});

describe("the conditional update", () => {
  /** A registry with one commit, and the next one written but not yet on the branch. */
  async function ready() {
    const registry = githubRegistry();
    const [head] = seed(registry.repository, [
      { ...README, "repos/2002.json": unmanagedRecordText() },
    ]) as [string];
    const store = registry.store();
    const write = (parent: string, text: string) =>
      store.writeCommit({
        parent,
        files: { "repos/1001.json": text },
        message: "a change",
        timeMs: registry.clock.nowMs(),
      });
    return { ...registry, head, store, write, next: await write(head, "1\n") };
  }
  const branch = LOCATION.branch;
  const ref = `refs/heads/${branch}`;

  test("a move that is no fast-forward is an error while the branch holds the expected commit", async () => {
    const { store, head, next, repository } = await ready();
    expect(await store.updateRef(branch, next, head)).toBe("updated");
    await expect(store.updateRef(branch, head, next)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    expect(repository.refs.get(ref)).toBe(next);
  });

  test("no update is ever forced, not even where no rule would stop it", async () => {
    const { repository, store } = githubRegistry({ protected: false });
    const [root, head] = seed(repository, longHistory(2)) as [string, string];
    await expect(store().updateRef(branch, root, head)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    expect(repository.refs.get(ref)).toBe(head);
  });

  test("a caller that may not write is denied, and the branch stays", async () => {
    const registry = githubRegistry();
    const [root, next] = seed(registry.repository, longHistory(2)) as [
      string,
      string,
    ];
    registry.repository.refs.set(ref, root);
    await expect(
      registry.store({ as: "reader" }).updateRef(branch, next, root),
    ).rejects.toBeInstanceOf(RegistryDeniedError);
    expect(registry.repository.refs.get(ref)).toBe(root);
  });

  test("an update whose answer is lost throws, and the service finds that it landed", async () => {
    const registry = await ready();
    const { store, fake, repository, head, next } = registry;
    fake.hook = (request, serve) => {
      const answer = serve();
      if (request.operation !== "JigRegistryUpdate") return answer;
      throw new TypeError("the connection was reset");
    };
    await expect(store.updateRef(branch, next, head)).rejects.toBeInstanceOf(
      TransientRegistryError,
    );
    expect(repository.refs.get(ref)).toBe(next);
    expect(
      await bindings(registry, store).activate(OTHER, ACTIVATION),
    ).toMatchObject({ mode: "managed", pinnedInstanceId: "hub-a" });
  });

  test("two attempts to make the same move cannot both report success", async () => {
    const { store, head, next } = await ready();
    expect(await store.updateRef(branch, next, head)).toBe("updated");
    await expect(store.updateRef(branch, next, head)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
  });

  test("the service identifies its own applied update after a GraphQL error", async () => {
    const registry = await ready();
    const { store, fake, head, next } = registry;
    fake.hook = (request, serve) => {
      const answer = serve();
      return request.operation === "JigRegistryUpdate"
        ? Response.json({ errors: [{ message: "Something went wrong" }] })
        : answer;
    };
    await expect(store.updateRef(branch, next, head)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    expect(
      await bindings(registry, store).activate(OTHER, ACTIVATION),
    ).toMatchObject({ mode: "managed", pinnedInstanceId: "hub-a" });
  });

  test("an update error remains ambiguous when another writer moved on from the proposed commit", async () => {
    const { store, fake, repository, head, next, write } = await ready();
    const later = await write(next, "2\n");
    fake.hook = (request, serve) => {
      const answer = serve();
      if (request.operation !== "JigRegistryUpdate") return answer;
      repository.refs.set(ref, later);
      return Response.json({ errors: [{ message: "Something went wrong" }] });
    };
    await expect(store.updateRef(branch, next, head)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
  });

  test("a refused update whose branch moved before it was read again is a conflict, and the service tries again", async () => {
    const registry = await ready();
    const { store, fake, repository, head, next, write } = registry;
    const rival = await write(head, "rival\n");
    let refusals = 0;
    fake.hook = (request, serve) => {
      if (request.operation !== "JigRegistryUpdate" || refusals > 0)
        return serve();
      refusals += 1;
      repository.refs.set(ref, rival);
      return Response.json({ errors: [{ message: "Something went wrong" }] });
    };
    expect(await store.updateRef(branch, next, head)).toBe("conflict");
    refusals = 0;
    repository.refs.set(ref, head);
    expect(
      await bindings(registry, store).activate(OTHER, ACTIVATION),
    ).toMatchObject({ mode: "managed", pinnedInstanceId: "hub-a" });
    expect(repository.history(repository.refs.get(ref) as string)).toHaveLength(
      3,
    );
  });

  test("an answer that does not show the update ran is settled by the branch", async () => {
    for (const answer of [{}, { data: null }, { data: { updateRefs: null } }]) {
      const { store, fake, head, next } = await ready();
      fake.hook = (request, serve) =>
        request.operation === "JigRegistryUpdate"
          ? Response.json(answer)
          : serve();
      await expect(store.updateRef(branch, next, head)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
    }
  });

  test("a denied update is a denial even when the branch has moved, never a lost race", async () => {
    const { store, fake, repository, head, next, write } = await ready();
    const rival = await write(head, "rival\n");
    fake.hook = (request, serve) => {
      if (request.operation !== "JigRegistryUpdate") return serve();
      repository.refs.set(ref, rival);
      return Response.json({
        errors: [{ type: "FORBIDDEN", message: "not accessible" }],
      });
    };
    await expect(store.updateRef(branch, next, head)).rejects.toBeInstanceOf(
      RegistryDeniedError,
    );
  });

  test("a refusal that leaves the branch where it was is an error, never a conflict", async () => {
    const { store, fake, head, next } = await ready();
    fake.hook = (request, serve) =>
      request.operation === "JigRegistryUpdate"
        ? Response.json({ errors: [{ message: "Something went wrong" }] })
        : serve();
    await expect(store.updateRef(branch, next, head)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
  });

  test("a commit's dates are the time it was given, and its author is fixed", async () => {
    const { fake, store, head } = await ready();
    fake.requests.length = 0;
    await store.writeCommit({
      parent: head,
      files: { "a.json": "{}\n" },
      message: "a change",
      timeMs: 1_700_000_000_999,
    });
    const signature = {
      name: "Jig source bindings",
      email: "source-bindings@jig.invalid",
      date: "2023-11-14T22:13:20Z",
    };
    expect(fake.requests.at(-1)?.body).toMatchObject({
      message: "a change",
      parents: [head],
      author: signature,
      committer: signature,
    });
  });

  test("an update of a branch that is gone is a conflict, and starts no new branch", async () => {
    const { store, repository, head, next } = await ready();
    repository.refs.clear();
    expect(await store.updateRef(branch, next, head)).toBe("conflict");
    expect(await store.updateRef(branch, head, head)).toBe("conflict");
    expect([...repository.refs]).toEqual([]);
  });
});
