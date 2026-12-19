// Scope: the GitHub source-binding adapter over the governed transport and a
// fake GitHub: the registry port's contract, how many requests a long history
// takes, and the conditional update when its answer is lost, is an error, or
// comes while others write.
import { describe, expect, test } from "bun:test";
import {
  type GitRefStore,
  RegistryDeniedError,
  RegistryOperationError,
  TransientRegistryError,
} from "../../../packages/hub/src/core/source-bindings/git-ref-store.ts";
import type { RepositorySubject } from "../../../packages/hub/src/core/source-bindings/subjects.ts";
import {
  recordText,
  refused,
  service,
} from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { gitRefStoreContract } from "../../../packages/hub/src/core/source-bindings/__tests__/ref-store-contract.ts";
import {
  attested,
  githubRegistry,
  type GitHubRegistry,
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
      // 350 commits in queries of 25, the record and the declaration together.
      JigRegistryFiles: 14,
      // No record in the first commit, and no declaration in any.
      JigRegistryAbsence: 2,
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

  test("a history too long for one pass is refused, and the next pass goes on from what was read", async () => {
    const registry = githubRegistry();
    seed(registry.repository, longHistory(450));
    registry.fake.hook = (request, serve) => {
      if (request.operation === "JigRegistryHistory")
        registry.clock.advance(1_200);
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

describe("the conditional update", () => {
  /** A registry with one commit, and the next one written but not yet on the branch. */
  async function ready() {
    const registry = githubRegistry();
    const [head] = seed(registry.repository, [README]) as [string];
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
