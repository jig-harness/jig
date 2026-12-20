// Scope: which repository the GitHub source-binding adapter accepts as the
// registry, and when it reports the registry's branch as protected: whose
// bypass list it can read, what an operator's attestation stands in for, and
// when an edit ends it.
import { describe, expect, test } from "bun:test";
import {
  type GitRefStore,
  RegistryDeniedError,
  RegistryOperationError,
} from "../../../packages/hub/src/core/source-bindings/git-ref-store.ts";
import type { RulesetDefinition } from "./fake-repository.ts";
import {
  attested,
  type GitHubRegistry,
  githubRegistry,
  LOCATION,
  refuseUnknownRequests,
  type StoreOptions,
  seed,
} from "./github-registry.ts";

refuseUnknownRequests();

const BOTH = { nonFastForwardBlocked: true, deletionBlocked: true };
const NEITHER = { nonFastForwardBlocked: false, deletionBlocked: false };
const README = { "README.md": "Source bindings.\n" };
/** The bypass entry of the built-in admin role. */
const ADMINS = {
  actor_id: 5,
  actor_type: "RepositoryRole",
  bypass_mode: "always",
};

/** Every operation of the port, over the commit `oid`. */
const operations = (store: GitRefStore, oid: string) => ({
  protection: () => store.protection(LOCATION.branch),
  readRef: () => store.readRef(LOCATION.branch),
  readCommit: () => store.readCommit(oid),
  readFile: () => store.readFile(oid, "README.md"),
  listFiles: () => store.listFiles(oid),
  isAncestor: () => store.isAncestor(oid, oid),
  writeCommit: () =>
    store.writeCommit({
      parent: oid,
      files: { "a.json": "{}\n" },
      message: "a change",
      timeMs: 0,
    }),
  writeFirstCommit: () =>
    store.writeCommit({
      parent: null,
      files: { "a.json": "{}\n" },
      message: "a change",
      timeMs: 0,
    }),
  updateRef: () => store.updateRef(LOCATION.branch, oid, oid),
});

/** The error each port operation of a store opened with `options` fails with. */
async function refusals(
  registry: GitHubRegistry,
  options: StoreOptions,
): Promise<[string, unknown][]> {
  const [oid] = seed(registry.repository, [README]) as [string];
  return Promise.all(
    Object.entries(operations(registry.store(options), oid)).map(
      async ([name, run]): Promise<[string, unknown]> => [
        name,
        await run().then(
          (value) => value,
          (error: unknown) => error,
        ),
      ],
    ),
  );
}

describe("the repository an operation reaches", () => {
  const wrong: [string, StoreOptions, string][] = [
    [
      "the repository at that name is another one",
      { registry: { repositoryId: "4005" } },
      "it is repository 4004, not 4005",
    ],
    [
      "its owner is another namespace",
      { registry: { location: { ...LOCATION, ownerId: "9009" } } },
      "its owner is 9001, not 9009",
    ],
  ];
  for (const [name, options, reason] of wrong)
    test(`no operation answers or writes when ${name}`, async () => {
      const registry = githubRegistry();
      for (const [operation, error] of await refusals(registry, options)) {
        expect([operation, error]).toEqual([
          operation,
          expect.any(RegistryOperationError),
        ]);
        expect(String(error)).toContain(reason);
      }
      expect(
        registry.fake.requests.filter(
          ({ method, operation }) =>
            operation === "JigRegistryUpdate" ||
            (method !== "GET" && operation === null),
        ),
      ).toEqual([]);
    });

  test("a renamed registry is not followed to its new name", async () => {
    const registry = githubRegistry();
    registry.repository.formerNames.push(LOCATION.repository);
    registry.repository.name = "registry";
    for (const [operation, error] of await refusals(registry, {}))
      expect([operation, error]).toEqual([
        operation,
        expect.any(RegistryDeniedError),
      ]);
  });

  test("a repository the credential may not see proves nothing: no operation answers", async () => {
    const registry = githubRegistry();
    for (const [operation, error] of await refusals(registry, {
      as: "stranger",
    }))
      expect([operation, error]).toEqual([
        operation,
        expect.any(RegistryDeniedError),
      ]);
  });

  test("a registry under a personal account is read like one under an organization", async () => {
    const registry = githubRegistry({ ownerType: "User" });
    const [oid] = seed(registry.repository, [README]) as [string];
    expect(await registry.store().readRef(LOCATION.branch)).toBe(oid);
  });
});

describe("the protection of the branch", () => {
  const protection = (registry: GitHubRegistry, options?: StoreOptions) =>
    registry.store(options).protection(LOCATION.branch);
  const unproven = (
    registry: GitHubRegistry,
    options: StoreOptions,
    reason: string,
  ) =>
    expect(protection(registry, options)).rejects.toEqual(
      expect.objectContaining({
        name: "RegistryOperationError",
        message: expect.stringContaining(reason),
      }),
    );

  for (const as of ["reader", "writer"] as const)
    test(`a ${as} sees no bypass list, so the operator's attestation must stand in for it`, async () => {
      const registry = githubRegistry();
      await unproven(
        registry,
        { as },
        "ruleset 70 does not show this credential who may bypass it, and the configuration holds no attestation for it",
      );
      expect(
        await protection(registry, { as, attestations: attested(registry) }),
      ).toEqual(BOTH);
      await unproven(
        registry,
        { as, attestations: [{ id: 71, updatedAt: "2023-11-14T22:14:20Z" }] },
        "holds no attestation",
      );
    });

  test("any later edit of the ruleset ends an attestation, until a person records the new one", async () => {
    const registry = githubRegistry();
    const attestations = attested(registry);
    registry.repository.editRuleset(70, { name: "registry branch" });
    await unproven(
      registry,
      { as: "reader", attestations },
      "after the attestation of",
    );
    expect(
      await protection(registry, {
        as: "reader",
        attestations: attested(registry),
      }),
    ).toEqual(BOTH);
  });

  test("a ruleset some actor may bypass protects nothing", async () => {
    const registry = githubRegistry();
    registry.repository.editRuleset(70, {
      bypass_actors: [
        { actor_id: 12, actor_type: "Team", bypass_mode: "pull_request" },
      ],
    });
    expect(await protection(registry)).toEqual(NEITHER);
    registry.repository.editRuleset(70, { bypass_actors: [ADMINS] });
    expect(await protection(registry)).toEqual(NEITHER);
  });

  test("an attestation does not stand when GitHub says the credential may bypass the ruleset", async () => {
    const registry = githubRegistry();
    registry.fake.hook = async (request, serve) => {
      const answer = serve();
      if (!request.route.endsWith("rulesets/70")) return answer;
      const ruleset = (await answer.json()) as object;
      return Response.json({ ...ruleset, current_user_can_bypass: "always" });
    };
    expect(
      await protection(registry, {
        as: "reader",
        attestations: attested(registry),
      }),
    ).toEqual(NEITHER);
  });

  test("an organization's ruleset counts like the repository's own", async () => {
    const registry = githubRegistry({ protected: false });
    registry.repository.addRuleset({}, "Organization");
    expect(await protection(registry)).toEqual(BOTH);
    expect(
      await protection(registry, {
        as: "reader",
        attestations: attested(registry),
      }),
    ).toEqual(BOTH);
  });

  test("each rule counts for itself, and one ruleset that holds is enough", async () => {
    const registry = githubRegistry({ protected: false });
    const { repository } = registry;
    repository.addRuleset({ rules: [{ type: "deletion" }] });
    expect(await protection(registry)).toEqual({
      nonFastForwardBlocked: false,
      deletionBlocked: true,
    });
    repository.addRuleset({
      rules: [{ type: "non_fast_forward" }],
      bypass_actors: [ADMINS],
    });
    expect(await protection(registry)).toEqual({
      nonFastForwardBlocked: false,
      deletionBlocked: true,
    });
    repository.addRuleset({ rules: [{ type: "non_fast_forward" }] });
    expect(await protection(registry)).toEqual(BOTH);
    // The first ruleset is attested and the last is, the bypassed one is not.
    expect(
      await protection(registry, {
        as: "reader",
        attestations: attested(registry).filter(({ id }) => id !== 71),
      }),
    ).toEqual(BOTH);
  });

  const elsewhere: [string, Partial<RulesetDefinition>][] = [
    ["is only being evaluated", { enforcement: "evaluate" }],
    ["is off", { enforcement: "disabled" }],
    [
      "targets another branch",
      {
        conditions: { ref_name: { include: ["refs/heads/next"], exclude: [] } },
      },
    ],
  ];
  for (const [name, change] of elsewhere)
    test(`a ruleset that ${name} protects nothing`, async () => {
      const registry = githubRegistry();
      registry.repository.editRuleset(70, change);
      expect(await protection(registry)).toEqual(NEITHER);
    });

  test("a ruleset switched off after the branch's rules were listed protects nothing", async () => {
    const registry = githubRegistry();
    registry.fake.hook = (request, serve) => {
      if (request.route.endsWith("rulesets/70"))
        registry.repository.editRuleset(70, { enforcement: "disabled" });
      return serve();
    };
    expect(await protection(registry)).toEqual(NEITHER);
  });

  test("a rule missing from the ruleset detail cannot count even if the branch still lists it", async () => {
    const registry = githubRegistry();
    registry.fake.hook = async (request, serve) => {
      const answer = serve();
      if (!request.route.endsWith("rulesets/70")) return answer;
      const ruleset = (await answer.json()) as object;
      return Response.json({ ...ruleset, rules: [{ type: "deletion" }] });
    };
    expect(await protection(registry)).toEqual({
      nonFastForwardBlocked: false,
      deletionBlocked: true,
    });
  });

  test("a ruleset retargeted while reading its detail protects nothing", async () => {
    const registry = githubRegistry();
    registry.fake.hook = (request, serve) => {
      const answer = serve();
      if (request.route.endsWith("rulesets/70"))
        registry.repository.editRuleset(70, {
          conditions: {
            ref_name: { include: ["refs/heads/next"], exclude: [] },
          },
        });
      return answer;
    };
    expect(await protection(registry)).toEqual(NEITHER);
  });

  for (const as of ["admin", "reader"] as const)
    test(`a bypass added after the ruleset was read protects nothing, for ${as === "admin" ? "an administrator" : "a reader"}`, async () => {
      const registry = githubRegistry();
      const attestations = attested(registry);
      let lists = 0;
      registry.fake.hook = (request, serve) => {
        const answer = serve();
        // The second list of the branch's rules is asked for after the detail.
        if (request.route.includes("/rules/branches/") && ++lists === 2)
          registry.repository.editRuleset(70, { bypass_actors: [ADMINS] });
        return answer;
      };
      expect(await protection(registry, { as, attestations })).toEqual(NEITHER);
    });

  test("the rules of every page count", async () => {
    const registry = githubRegistry({ protected: false });
    registry.repository.addRuleset({
      rules: Array.from({ length: 130 }, () => ({ type: "update" })),
    });
    registry.repository.addRuleset();
    expect(await protection(registry)).toEqual(BOTH);
    expect(
      registry.fake.requests.filter(({ route }) =>
        route.includes("/rules/branches/main"),
      ),
    ).toHaveLength(4);
  });

  test("a branch name with a slash is one branch", async () => {
    const registry = githubRegistry({ protected: false });
    registry.repository.addRuleset({
      conditions: {
        ref_name: { include: ["refs/heads/registry/main"], exclude: [] },
      },
    });
    expect(await registry.store().protection("registry/main")).toEqual(BOTH);
    expect(await registry.store().protection("registry")).toEqual(NEITHER);
  });

  const malformed: [string, string, unknown][] = [
    ["a rule with no ruleset", "main", [{ type: "deletion" }]],
    ["a rule that is no object", "main", ["deletion"]],
    [
      "an answer for another ruleset",
      "rulesets/70",
      { id: 71, enforcement: "active", bypass_actors: [] },
    ],
    [
      "a ruleset without its state",
      "rulesets/70",
      { id: 70, bypass_actors: [] },
    ],
    [
      "a bypass list that is no list",
      "rulesets/70",
      { id: 70, enforcement: "active", bypass_actors: null },
    ],
    ["a ruleset that is no object", "rulesets/70", []],
  ];
  for (const [name, route, answer] of malformed)
    test(`${name} is an error, never protection`, async () => {
      const registry = githubRegistry();
      registry.fake.hook = (request, serve) =>
        request.route.split("?")[0]?.endsWith(route) === true
          ? Response.json(answer)
          : serve();
      await expect(protection(registry)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
    });
});
