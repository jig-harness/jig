// What a local run accepts as proof that a repository is unmanaged
// (`OP-ID-11`, `OP-WORK-09`), against the strict fake GitHub: where its
// registry may be, what the registry's history must show, which answers prove
// nothing, and that every read is a governed call of the public API.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type Admission,
  provenTargets,
  unmanagedProblem,
} from "../../../packages/harness/src/local/admission.ts";
import type { OperatorStatement } from "../../../packages/harness/src/local/registries.ts";
import {
  START_MS,
  unmanagedRecordText,
} from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { serializeOrgDefault } from "../../../packages/hub/src/core/source-bindings/mode-record.ts";
import {
  budgetGovernor,
  credentialKey,
  memoryBudgetStore,
  TrackerRateLimited,
} from "../../../plugin/shared/outbound/budget.ts";
import {
  APP,
  type Edit,
  Estate,
  INSTALLATION,
  NAMED,
  NO_REGISTRY,
  PERSON,
  REGISTRY,
  records,
  said,
  UNMANAGED,
} from "./github-estate.ts";

const TARGET = { host: "github.com", owner: APP.owner, name: APP.name };
const MANAGED = "it is managed by a hub";
const withOtherRecord = async () =>
  (await records(UNMANAGED)).map((tree) => ({
    ...tree,
    "repos/1002.json": unmanagedRecordText(),
  }));
const DRAINED = {
  ...UNMANAGED,
  authorityGeneration: 2,
  drainedRemoval: { authorizedBy: "owner", drainedAtMs: START_MS },
};

let estate: Estate;
beforeEach(() => {
  estate = new Estate();
});
afterEach(() => expect(estate.fake.defects).toEqual([]));

/** Why `estate` proves nothing about its repository, or undefined when it proves it unmanaged. */
async function problem(
  options: { token?: string; stated?: OperatorStatement } = {},
): Promise<string | undefined> {
  const refused = await unmanagedProblem([TARGET], () => ({
    ok: true,
    value: {
      github: estate.github(options.token),
      stated: options.stated ?? estate.stated(),
    } satisfies Admission,
  }));
  if (refused === undefined) return undefined;
  expect(refused.code).toBe("authority-unverified");
  expect(refused.reason).toStartWith("github.com/");
  return refused.reason;
}

/** The property an administrator sets to name the registry. */
const property = (value: unknown) => [
  { property_name: "team", value: "any" },
  { property_name: "jig_authority_registry", value },
];

describe("the registry's record decides", () => {
  test("an unmanaged record proves the repository unmanaged", async () => {
    estate.registry(await records(UNMANAGED));
    expect(await problem()).toBeUndefined();
  });

  test("a managed record refuses", async () => {
    estate.registry(await records({}));
    expect(await problem()).toContain(MANAGED);
  });

  test("a binding that was drained and removed is unmanaged", async () => {
    estate.registry(await records({}, DRAINED));
    expect(await problem()).toBeUndefined();
  });

  test("a repository named twice is proven once", async () => {
    estate.registry(await withOtherRecord());
    estate.repository("other", 1002);
    const refused = await unmanagedProblem(
      [TARGET, { ...TARGET, name: "other" }, { ...TARGET, name: "APP" }],
      () => ({
        ok: true,
        value: { github: estate.github(), stated: estate.stated() },
      }),
    );
    expect(refused).toBeUndefined();
    const read = (route: string) =>
      estate.fake.requests.filter(
        (request) => request.route.toLowerCase() === route,
      ).length;
    expect(read("repos/acme/app")).toBe(1);
    expect(read("repos/acme/other")).toBe(1);
  });
});

describe("an operator's statement that fits nobody refuses", () => {
  test("when it gives the owner another ID", async () => {
    estate.registry(await records({}), { name: "hub-records", id: 5005 });
    const [registry] = NAMED("hub-records", 5005).registries;
    const stated = said({ registries: [{ ...registry, ownerId: "1" }] });
    expect(await problem({ stated })).toContain("another ownerId");
  });
});

describe("a registry kept elsewhere is found", () => {
  const ELSEWHERE = { name: "hub-records", id: 5005 };

  const HIDDEN = "conventional registry acme/.jig-hub-authority is not shown";

  test("by the operator's configuration, which a person's own account may use alone", async () => {
    estate = new Estate({ ownerType: "User" });
    estate.registry(await records({}), ELSEWHERE);
    expect(
      await problem({ stated: said(NAMED("hub-records", 5005)) }),
    ).toContain(MANAGED);
  });

  test("and an organization's own conventional repository must still be shown", async () => {
    estate.registry(await records({}), ELSEWHERE);
    expect(
      await problem({ stated: said(NAMED("hub-records", 5005)) }),
    ).toContain(HIDDEN);
  });

  test.each(["hub-records", "acme/hub-records"])(
    "by the organization's property %p, which is read and followed",
    async (value) => {
      estate.registry(await records({}), ELSEWHERE);
      estate.properties = property(value);
      expect(await problem()).toContain(HIDDEN);
      expect(
        estate.fake.requests.some(
          ({ route }) => route === "repos/acme/hub-records",
        ),
      ).toBe(true);
    },
  );

  test("and two different places prove nothing", async () => {
    estate.registry(await records({}), ELSEWHERE);
    estate.registry(await records(UNMANAGED));
    estate.properties = property("hub-records");
    expect(await problem()).toContain("registry-ambiguous");
    estate.properties = [];
    expect(
      await problem({ stated: said(NAMED("hub-records", 5005)) }),
    ).toContain("registry-ambiguous");
  });

  test("and one place named in every way is one registry", async () => {
    estate.registry(await records(UNMANAGED));
    estate.properties = property(REGISTRY);
    expect(await problem({ stated: said(NAMED()) })).toBeUndefined();
  });

  test.each(["other/hub-records", "acme/a/b", "..", "", 7])(
    "and a property that names no repository of the owner refuses: %p",
    async (value) => {
      estate.registry(await records(UNMANAGED));
      estate.properties = property(value);
      expect(await problem()).toContain("names no repository of acme");
    },
  );

  test("and a property whose registry is not shown refuses", async () => {
    estate.registry(await records(UNMANAGED));
    estate.properties = property("hub-records");
    expect(await problem()).toContain("is not shown to this credential");
  });

  test("and a property a repository's own administrators may set is no authority", async () => {
    estate.registry(await records(UNMANAGED));
    estate.properties = property(REGISTRY);
    for (const editable of ["org_and_repo_actors", null]) {
      estate.editableBy = editable;
      expect(await problem()).toContain("can be set by a repository's own");
    }
  });

  test("and properties that are malformed or declare the registry twice refuse", async () => {
    estate.registry(await records(UNMANAGED));
    estate.properties = [7, ...property(REGISTRY)];
    expect(await problem()).toContain("not in a form that can be read");
    estate.properties = [{ property_name: 7, value: "hub-records" }];
    expect(await problem()).toContain("not in a form that can be read");
    estate.properties = [...property(REGISTRY), ...property("hub-records")];
    expect(await problem()).toContain("more than once");
  });

  test("and a conventional registry that is not shown refuses a credential that cannot see everything", async () => {
    estate.registry(await records(UNMANAGED), {
      name: "hub-records",
      id: 5005,
    });
    estate = new Estate({ ownerType: "Organization" });
    expect(
      await problem({ stated: said(NAMED("hub-records", 5005)) }),
    ).toContain("conventional registry acme/.jig-hub-authority is not shown");
  });

  test("and properties that cannot be read refuse", async () => {
    estate.registry(await records(UNMANAGED));
    estate.answers.set("repos/acme/app/properties/values", () =>
      Response.json({ message: "Forbidden" }, { status: 403 }),
    );
    expect(await problem()).toContain("could not be read");
  });
});

describe("where no registry is found, the operator's word decides", () => {
  /** A repository of each kind of owner whom the person's token is not. */
  const OTHERS: [string, () => Estate][] = [
    ["an organization's repository", () => new Estate()],
    [
      "another person's repository",
      () => {
        const made = new Estate({ ownerType: "User" });
        made.account = { login: "other", id: 1 };
        return made;
      },
    ],
  ];

  test.each(OTHERS)(
    "%s is unmanaged when they say so, and not when they say nothing",
    async (_, made) => {
      estate = made();
      expect(await problem()).toBeUndefined();
      expect(await problem({ stated: said({}) })).toContain(
        `only if nobody runs a hub for it, state that by adding ${JSON.stringify(NO_REGISTRY)}`,
      );
    },
  );

  test.each(OTHERS)(
    "%s is refused all the same when GitHub shows a registry",
    async (_, made) => {
      estate = made();
      const stated = said({ ownersWithoutRegistry: [NO_REGISTRY] });
      estate.registry(await records({}));
      expect(await problem({ stated })).toContain(MANAGED);
      estate = made();
      estate.registry(await records(UNMANAGED));
      expect(await problem({ stated })).toContain(
        "says that acme has no registry, but there is one at",
      );
    },
  );

  test("a fork of somebody else's repository needs their word for both owners", async () => {
    estate = new Estate({ ownerType: "User" });
    const maker = { login: "other", id: 7007 };
    estate.repository("lib", 2002, maker);
    estate.parents.set("acme/app", "other/lib");
    const both = [
      NO_REGISTRY,
      { ...NO_REGISTRY, owner: maker.login, ownerId: String(maker.id) },
    ];
    expect(
      await problem({ stated: said({ ownersWithoutRegistry: both }) }),
    ).toBeUndefined();
    const reason = await problem();
    expect(reason).toStartWith("github.com/other/lib: ");
    expect(reason).toContain(JSON.stringify(both[1]));
  });

  test("a registry that GitHub hides is passed over on their word alone", async () => {
    estate.registry(await records({}));
    estate.hide(`acme/${REGISTRY}`);
    const stated = said({ ownersWithoutRegistry: [NO_REGISTRY] });
    expect(await problem({ stated })).toBeUndefined();
    expect(await problem({ stated: said({}) })).toContain(
      "where GitHub hides a registry from you",
    );
    // One that they name is not passed over.
    expect(await problem({ stated: said(NAMED()) })).toContain("is not shown");
  });

  // The limit that ADR-0035 states: only the named places are asked.
  test.each(OTHERS)(
    "%s: a registry in sight under another name is passed over on their word",
    async (_, made) => {
      estate = made();
      const place = { name: "hub-records", id: 5005 };
      estate.registry(await records({}), place);
      const none = said({ ownersWithoutRegistry: [NO_REGISTRY] });
      expect(await problem({ stated: none })).toBeUndefined();
      expect(await problem({ stated: said({}) })).toContain(
        "which is not searched for",
      );
      expect(
        await problem({ stated: said(NAMED(place.name, place.id)) }),
      ).toContain("is not shown");
    },
  );

  test.each(["Organization", "User"] as const)(
    "a hub's open pull request shows a binding that no registry has (%s)",
    async (ownerType) => {
      estate = new Estate({ ownerType });
      const pull = (ref: string, id: number, body: string | null) => ({
        body,
        head: { ref, repo: { id } },
      });
      const own = `<!-- jig:publication ${"0".repeat(32)} -->`;
      const mark = `Text.\n\n${own}\n<!-- jig:hub hub-a -->`;
      // Only a branch the publisher names, in the repository itself, counts.
      estate.pulls = [
        pull("jig/issue-12-1", APP.id, null),
        pull("jig/issue-12-1", 6006, mark),
        pull("feature", APP.id, mark),
      ];
      expect(await problem()).toBeUndefined();
      estate.pulls.push(
        pull(
          "jig/issue-12-2",
          APP.id,
          `${own}\n<!-- jig:hub other -->\n${mark}`,
        ),
      );
      expect(await problem()).toContain("the hub hub-a opened a pull request");
      estate.answers.set("repos/acme/app/pulls?state=open&per_page=100", () =>
        Response.json({ message: "Forbidden" }, { status: 403 }),
      );
      expect(await problem()).toContain("open pull requests, which may show");
    },
  );

  test.each<[string, (seen: Estate) => void]>([
    ["a token without the repo scope", (seen) => (seen.scopes = "read:org")],
    ["a token that names no scopes", (seen) => (seen.scopes = "")],
    [
      "another account's token",
      (seen) => (seen.account = { login: "other", id: 1 }),
    ],
    [
      "a token whose account cannot be read",
      (seen) => {
        seen.answers.set("user", () =>
          Response.json({ message: "Forbidden" }, { status: 403 }),
        );
      },
    ],
  ])(
    "%s works on their word, and not past a registry they name elsewhere",
    async (_, change) => {
      estate = new Estate({ ownerType: "User" });
      estate.registry(await records(UNMANAGED), {
        name: "hub-records",
        id: 5005,
      });
      change(estate);
      expect(await problem()).toBeUndefined();
      expect(await problem({ stated: said({}) })).toBeDefined();
      const stated = said(NAMED("hub-records", 5005));
      expect(await problem({ stated })).toContain(
        "does not show that it sees every repository of acme",
      );
    },
  );

  test.each(["Organization", "User"] as const)(
    "an App installation has no operator whose word could count (%s)",
    async (ownerType) => {
      estate = new Estate({ ownerType });
      const reason = await problem({ token: INSTALLATION });
      expect(reason).toContain("no registry was found, and");
      expect(reason).toContain("an App installation cannot show it");
    },
  );

  test("a registry that fails to answer is not an absent one", async () => {
    estate.answers.set(`repos/acme/${REGISTRY}`, () =>
      Response.json({ message: "Forbidden" }, { status: 403 }),
    );
    expect(await problem()).toContain("could not be read");
  });
});

describe("an operator who does not say where the owner's registry is", () => {
  const ELSEWHERE = "under another name or on another branch";
  const OTHER = { ...NO_REGISTRY, owner: "other", ownerId: "7" };
  const SILENT: [string, OperatorStatement][] = [
    ["nothing", said({})],
    [
      "another owner's registry only",
      said({ registries: [{ ...NAMED().registries[0], ...OTHER }] }),
    ],
    [
      "of another owner only that it has none",
      said({ ownersWithoutRegistry: [OTHER] }),
    ],
  ];

  test.each(SILENT)(
    "and says %s refuses where none is found",
    async (_, stated) => {
      estate = new Estate({ ownerType: "User" });
      const reason = await problem({ stated });
      expect(reason).toContain(ELSEWHERE);
      // The step that makes a first setup possible, ready to copy.
      expect(reason).toContain(
        `ask the owner first, and only if nobody runs a hub for it, state that by adding ${JSON.stringify(NO_REGISTRY)} to "ownersWithoutRegistry"`,
      );
    },
  );

  test("reads the whole step also for the longest names GitHub allows", async () => {
    const owner = { login: "o".repeat(39), id: 4_000_000_001 };
    const name = "r".repeat(100);
    estate = new Estate({ ownerType: "User" });
    estate.repository(name, 1003, owner);
    estate.account = { ...owner };
    const file = `/${"d".repeat(99)}`;
    const ownerId = String(owner.id);
    const ask = async (stated: OperatorStatement) => {
      const refused = await unmanagedProblem(
        [{ host: "github.com", owner: owner.login, name }],
        () => ({ ok: true, value: { github: estate.github(), stated } }),
      );
      return refused?.reason;
    };
    const entry = { forgeId: "github.com" as const, owner: owner.login };
    expect(await ask({ ...said({}), file })).toContain(
      `ask the owner first, and only if nobody runs a hub for it, state that by adding ${JSON.stringify({ ...entry, ownerId })} to "ownersWithoutRegistry"`,
    );
    const stated = said({ ownersWithoutRegistry: [{ ...entry, ownerId }] });
    expect(await ask({ ...stated, file })).toBeUndefined();
  });

  test("counts an entry by the owner's ID, which a rename does not change, and not by the name", async () => {
    estate = new Estate({ ownerType: "User" });
    const none = (change: Partial<typeof NO_REGISTRY>) =>
      said({ ownersWithoutRegistry: [{ ...NO_REGISTRY, ...change }] });
    expect(await problem({ stated: none({ ownerId: "7" }) })).toContain(
      ELSEWHERE,
    );
    expect(
      await problem({ stated: none({ owner: "former" }) }),
    ).toBeUndefined();
  });

  test.each(SILENT)(
    "and says %s refuses an unmanaged record",
    async (_, stated) => {
      estate.registry(await records(UNMANAGED));
      const reason = await problem({ stated });
      expect(reason).toContain(ELSEWHERE);
      expect(reason).toContain(
        "acme/.jig-hub-authority (repositoryId 4004) on main",
      );
      // A registry was found, so saying there is none is no way out.
      expect(reason).not.toContain("ownersWithoutRegistry");
    },
  );

  test("is told that the repository is managed where that is found", async () => {
    estate.registry(await records({}));
    expect(await problem({ stated: said({}) })).toContain(MANAGED);
  });

  test("and who says there is none is not believed where one is found", async () => {
    estate.registry(await records(UNMANAGED));
    const stated = said({ ownersWithoutRegistry: [NO_REGISTRY] });
    expect(await problem({ stated })).toContain(
      "says that acme has no registry, but there is one at acme/.jig-hub-authority",
    );
  });

  test("nothing else is asked of GitHub to find it", async () => {
    estate = new Estate({ ownerType: "User" });
    expect(await problem()).toBeUndefined();
    const told = estate.fake.operations();
    estate.fake.requests.length = 0;
    expect(await problem({ stated: said({}) })).toBeDefined();
    expect(estate.fake.operations()).toEqual(told);
  });
});

describe("the proof names the registry that made it", () => {
  test("so a run can see that a second proof found another one", async () => {
    estate = new Estate({ ownerType: "User" });
    estate.registry(await records(UNMANAGED));
    estate.registry(await records(UNMANAGED), {
      name: "hub-records",
      id: 5005,
    });
    const prove = (stated: OperatorStatement) =>
      provenTargets([TARGET], () => ({
        ok: true,
        value: { github: estate.github(), stated },
      }));
    const first = await prove(said(NAMED()));
    estate.hide(`acme/${REGISTRY}`);
    const second = await prove(said(NAMED("hub-records", 5005)));
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.value[0]?.registry).not.toBe(second.value[0]?.registry);
      expect(second.value[0]?.registry).toContain("5005@");
    }
  });
});

describe("a pull request named by its address", () => {
  test("is proven with the repository of its head, so a head that moved is seen", async () => {
    estate.registry(await withOtherRecord());
    estate.repository("fork", 1002);
    const prove = () =>
      provenTargets([{ ...TARGET, pull: 3 }], () => ({
        ok: true,
        value: { github: estate.github(), stated: estate.stated() },
      }));
    estate.heads.set(3, "acme/app");
    const first = await prove();
    estate.heads.set(3, "acme/fork");
    const second = await prove();
    expect(first.ok && second.ok).toBe(true);
    expect(Bun.deepEquals(first, second)).toBe(false);
    expect(first.ok && first.value[0]?.heads).toEqual([
      {
        pull: 3,
        repository: "github.com/acme/app",
        commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      },
    ]);
  });

  test("is proven with the commit of its head, so a push in the same repository is seen", async () => {
    estate.registry(await records(UNMANAGED));
    const prove = () =>
      provenTargets([{ ...TARGET, pull: 3 }], () => ({
        ok: true,
        value: { github: estate.github(), stated: estate.stated() },
      }));
    const first = await prove();
    expect(await prove()).toEqual(first);
    estate.headFiles.set(3, { "pushed.txt": "pushed\n" });
    const second = await prove();
    expect(first.ok && second.ok).toBe(true);
    expect(Bun.deepEquals(first, second)).toBe(false);
  });

  const PULL = { ...TARGET, pull: 3 };
  const prove = () =>
    unmanagedProblem([PULL], () => ({
      ok: true,
      value: { github: estate.github(), stated: estate.stated() },
    }));

  test("is proven on both sides", async () => {
    estate.registry(await withOtherRecord());
    estate.heads.set(3, "acme/app");
    expect(await prove()).toBeUndefined();
    estate.repository("fork", 1002);
    estate.heads.set(3, "acme/fork");
    expect(await prove()).toBeUndefined();
    expect(
      estate.fake.requests.some(({ route }) => route === "repos/acme/fork"),
    ).toBe(true);
    estate.hide("acme/fork");
    expect((await prove())?.reason).toContain("github.com/acme/fork");
  });

  test("whose head repository is gone refuses", async () => {
    estate.registry(await records(UNMANAGED));
    estate.heads.set(3, null);
    expect((await prove())?.reason).toContain(
      "the head repository of pull request 3 cannot be established",
    );
  });

  test("that GitHub does not show refuses", async () => {
    estate.registry(await records(UNMANAGED));
    estate.absent.add(3);
    expect((await prove())?.reason).toContain("cannot be established");
  });
});

describe("the registry's history is verified, not only its head", () => {
  test.each<[string, Edit[]]>([
    ["a managed record that was deleted", [{}, null]],
    [
      "a managed record rewritten without a drained removal",
      [{}, { ...UNMANAGED, authorityGeneration: 2 }],
    ],
    [
      "a record that does not name the one before it",
      [{}, { ...DRAINED, priorDigest: "0".repeat(64) }],
    ],
    ["an unmanaged record that was deleted", [UNMANAGED, null]],
  ])("%s refuses", async (_, edits) => {
    estate.registry(await records(...edits));
    expect(await problem()).toMatch(/history-disputed|record-/);
  });

  test("a registry whose branch anyone can rewrite refuses", async () => {
    estate.registry(await records(UNMANAGED), { protected: false });
    expect(await problem()).toContain("unprotected");
  });

  test("a registry whose protection the caller cannot see whole refuses", async () => {
    estate = new Estate({ role: "read" });
    estate.registry(await records(UNMANAGED));
    expect(await problem()).toBeDefined();
  });

  test("a recordless GitHub repository needs an explicit record", async () => {
    estate.registry(await records());
    expect(await problem()).toContain("transfer-history-unverified");
  });
});

test("an owner's default cannot substitute for transfer history", async () => {
  const declaration = serializeOrgDefault({
    schemaVersion: 1,
    mode: "unmanaged",
    neverEnrolled: true,
    updatedAtMs: START_MS,
    priorDigest: null,
  });
  estate.registry([{ "org-default.json": declaration }]);
  expect(await problem()).toContain("transfer-history-unverified");
});

describe("what the targets are", () => {
  test("a fork is proven together with what it was made from", async () => {
    estate.registry(await withOtherRecord());
    estate.parents.set("acme/app", "acme/upstream");
    expect(await problem()).toStartWith("github.com/acme/upstream: ");
    estate.repository("upstream", 1002);
    expect(await problem()).toBeUndefined();
  });

  test("a fork that does not say what it was made from is not proven", async () => {
    estate.registry(await records(UNMANAGED));
    estate.parents.set("acme/app", "");
    expect(await problem()).toContain("did not show it whole");
  });

  test("a repository under a former name is not the one that was asked for", async () => {
    const [app] = estate.repositories;
    app?.formerNames.push(APP.name);
    if (app !== undefined) app.name = "renamed";
    expect(await problem()).toContain("did not show it whole under that name");
  });

  test("another host is refused before a credential is looked for", async () => {
    let asked = 0;
    const refused = await unmanagedProblem(
      [TARGET, { ...TARGET, host: "forge.example" }],
      () => {
        asked++;
        return {
          ok: true,
          value: { github: estate.github(), stated: estate.stated() },
        };
      },
    );
    expect(refused).toMatchObject({
      code: "authority-unverified",
      reason: expect.stringContaining("forge.example/acme/app: "),
    });
    expect(asked).toBe(0);
    expect(estate.fake.requests).toEqual([]);
  });
});

test("every read is a governed call, recorded under the run's own name", async () => {
  estate.registry(await records(UNMANAGED));
  expect(await problem()).toBeUndefined();
  expect(estate.calls).toHaveLength(estate.fake.requests.length);
  expect(new Set(estate.calls.map(({ caller }) => caller))).toEqual(
    new Set(["harness/local-run"]),
  );
  // The whole proof of one repository, as the pull request's cost has it.
  expect(estate.fake.operations()).toMatchInlineSnapshot(`
    [
      "GET repos/acme/app",
      "GET repos/acme/app/properties/values",
      "GET repos/acme/.jig-hub-authority",
      "GET repos/acme/.jig-hub-authority/rules/branches/main",
      "JigRegistryIdentity",
      "GET repos/acme/.jig-hub-authority/rulesets/70",
      "GET repos/acme/.jig-hub-authority/rules/branches/main",
      "GET repos/acme/.jig-hub-authority/rulesets/70",
      "JigRegistryRef",
      "JigRegistryFiles",
      "JigRegistryAbsence",
      "JigRegistryAbsence",
      "JigRegistryHistory",
      "JigRegistryFiles",
      "JigRegistryFiles",
      "JigRegistryAbsence",
      "JigRegistryAbsence",
    ]
  `);
});

test("a spent budget refuses the run before anything is sent", async () => {
  estate.registry(await records(UNMANAGED));
  const key = credentialKey("github", PERSON);
  const governor = budgetGovernor(memoryBudgetStore());
  const spent: string[] = [];
  const github = estate.github(PERSON, {
    governor: {
      ...governor,
      admit: (adapter, credential) => {
        spent.push(credential);
        throw new TrackerRateLimited(adapter, START_MS, "spent");
      },
    },
  });
  const refused = await unmanagedProblem([TARGET], () => ({
    ok: true,
    value: { github, stated: estate.stated() },
  }));
  expect(refused).toMatchObject({
    code: "authority-unverified",
    reason: expect.stringContaining("rate-limited"),
  });
  expect(new Set(spent)).toEqual(new Set([key]));
  expect(estate.fake.requests).toEqual([]);
});
