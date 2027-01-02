// Filing in a repository that a hub manages (`OP-WORK-09`), at the publication
// guard: the one request that creates the issue and the relations of that
// issue go through, each once, and everything else is refused as before. What
// the default branch says of labels and of the issues' place decides, whatever
// the checkout's own files say.
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { unmanagedGuard } from "../../../packages/harness/src/local/publication.ts";
import {
  Filing,
  type FilingRelation,
  withFiling,
} from "../../../packages/harness/src/shared/tracker/filing.ts";
import type { NewIssue } from "../../../plugin/shared/tracker/port.ts";
import {
  graphqlPublication,
  guardPublications,
  publicationRefusal,
} from "../../../plugin/shared/outbound/publication.ts";
import { git } from "../../plugin/artifact.ts";
import { Estate, labelId, records, UNMANAGED } from "./github-estate.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-filing-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const TAXONOMY = `version: 1
types: [{ id: bug }]
statuses: [{ id: todo }]
groups: [{ id: size, labels: [{ id: small }] }]
categories:
  - { id: area, prefix: "area:", labels: [{ id: app }] }
  - { id: hub, prefix: "hub:", labels: [{ id: routine }, { id: note }] }
  - { id: start, prefix: "start:", open: "[a-z]+" }
  - { id: pattern, prefix: "pattern:", open: "[a-z-]+" }
flags:
  - { id: go, fires: x, scope: shipping-item, apply_when: [y] }
`;
const CONFIG = `issue_tracker:
  adapter: github
  by_hand_labels: ["hub:routine", "start:", go]
  facets:
    priority: { store: label, prefix: "priority: " }
`;
const CREATE = `mutation TrackerCreate($input: CreateIssueInput!) {
  createIssue(input: $input) { issue { number url } }
}`;
const BLOCK = `mutation M($issueId: ID!, $blockingIssueId: ID!) {
  addBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) { issue { id } }
}`;
const RELATE = `mutation M($issueId: ID!, $relatedIssueId: ID!) {
  addRelatesTo(input: { issueId: $issueId, relatedIssueId: $relatedIssueId }) { clientMutationId }
}`;
const DRAFT: NewIssue = { title: "One", description: "Text", labels: [] };

let estate: Estate;
let said: string[];
let dir: string;
let made = 0;

beforeEach(async () => {
  estate = new Estate();
  estate.registry(await records({}));
  estate.branchFiles.set("acme/app:label-taxonomy.yaml", TAXONOMY);
  estate.branchFiles.set("acme/app:.config/jig.yaml", CONFIG);
  estate.nodes = (ids) =>
    ids.map((id) => ({
      __typename: "Issue",
      repository: {
        nameWithOwner: id.startsWith("X_") ? "acme/other" : "acme/app",
      },
    }));
  said = [];
  dir = join(scratch, `checkout-${made++}`);
  mkdirSync(join(dir, ".config"), { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["remote", "add", "origin", "https://github.com/acme/app.git"]);
  install();
});
afterEach(() => {
  guardPublications(undefined);
  expect(estate.fake.defects).toEqual([]);
});

/** GitHub where a hub is shown to manage `acme/<name>` beside `acme/app`. */
async function managingBoth(name: string): Promise<Estate> {
  const both = new Estate();
  both.repository(name, 1002);
  const [, text = {}] = await records({});
  both.registry([
    {},
    { ...text, "repos/1002.json": text["repos/1001.json"] as string },
  ]);
  for (const [path, file] of estate.branchFiles)
    both.branchFiles.set(path, file);
  both.nodes = estate.nodes;
  return both;
}

let environment: Record<string, string>;

/** Installs the guard of a process working in `dir` with `extra` in its environment. */
function install(extra: Record<string, string> = {}): void {
  environment = extra;
  guardPublications(
    unmanagedGuard(
      {
        place: {
          recordPath: join(dir, "none"),
          caller: { cwd: dir, uid: undefined },
          running: { platform: "none", executable: "none" },
        },
        env: {
          HOME: join(dir, "home"),
          JIG_HOME: join(dir, "person"),
          PATH: process.env.PATH,
          ...extra,
        },
        installed: () => ({
          ok: true,
          value: {
            record: { programs: { git: unshimmedGit() ?? "git" } },
          } as never,
        }),
        admission: () => ({
          ok: true,
          value: { github: estate.github(), stated: estate.stated() },
        }),
      },
      (line) => said.push(line),
    ),
  );
}

/** Why the guard refuses `document`, or null when it is sent. */
async function sent(
  document: string,
  variables: unknown,
): Promise<string | null> {
  const publication = graphqlPublication(document, variables, {
    system: "github",
    act: "GitHub GraphQL",
    repositories: [],
  });
  if (publication === null) throw new Error("the document writes nothing");
  return (await publicationRefusal(publication))?.reason ?? null;
}

const input = (labels: string[] = [], more: object = {}) => ({
  input: {
    repositoryId: "R_1",
    title: DRAFT.title,
    body: DRAFT.description,
    ...(labels.length === 0 ? {} : { labelIds: labels.map(labelId) }),
    ...more,
  },
});
const filing = (relations: FilingRelation[] = [], draft = DRAFT) =>
  new Filing("acme/app", draft, relations);
/** Sends the request that creates the issue, as the filing of a process of its own. */
const create = (labels: string[] = [], more: object = {}, one = filing()) => {
  install(environment);
  return withFiling(one, () => sent(CREATE, input(labels, more)));
};

const MANAGED = "it is managed by a hub";

describe("the request that creates the issue", () => {
  test("is sent with what a filing may hold, and only by a filing", async () => {
    const whole = input(["area:app", "bug", "small"], {
      issueTypeId: "IT_1",
      issueFields: [{ fieldId: "F_1", singleSelectOptionId: "o" }],
      parentIssueId: "I_1",
    });
    expect(await withFiling(filing(), () => sent(CREATE, whole))).toBeNull();
    expect(said).toEqual([]);
    expect(await sent(CREATE, whole)).toContain(MANAGED);
  });

  test("is sent once", async () => {
    await withFiling(filing(), async () => {
      expect(await sent(CREATE, input())).toBeNull();
      expect(await sent(CREATE, input())).toContain(MANAGED);
    });
  });

  test("is sent once when it is asked for twice at the same moment", async () => {
    const answers = await withFiling(filing(), () =>
      Promise.all([sent(CREATE, input()), sent(CREATE, input())]),
    );
    expect(answers.filter((answer) => answer === null)).toHaveLength(1);
  });

  test("is sent for the first filing of a process alone", async () => {
    expect(await create()).toBeNull();
    const second = filing();
    const reason = await withFiling(second, () => sent(CREATE, input()));
    expect(reason).toContain("this process has filed an issue already");
    expect(second.refusal).toContain("a command of its own");
  });

  test("is not sent once its caller gave up", async () => {
    const publication = graphqlPublication(CREATE, input(["area:app"]), {
      system: "github",
      act: "GitHub GraphQL",
      repositories: [],
    });
    if (publication === null) throw new Error("the document writes nothing");
    const caller = new AbortController();
    const reading = estate.labels;
    estate.labels = (ids) => {
      caller.abort();
      return reading(ids);
    };
    const refused = await withFiling(filing(), () =>
      publicationRefusal({ ...publication, signal: caller.signal }),
    );
    expect(caller.signal.aborted).toBe(true);
    expect(refused?.reason).toContain("publication was cancelled");
  });

  test("has to be the draft's own", async () => {
    await withFiling(filing(), async () => {
      for (const other of [{ title: "Two" }, { body: "Other" }])
        expect(await sent(CREATE, input([], other))).toContain(MANAGED);
    });
  });

  test("takes no other request along, in the same process and at the same time", async () => {
    const others: [string, object][] = [
      [
        "mutation M($id: ID!, $s: String) { updateIssue(input: { id: $id, body: $s }) { issue { id } } }",
        { id: "I_1", s: "x" },
      ],
      [
        "mutation M($id: ID!, $b: String!) { addComment(input: { subjectId: $id, body: $b }) { clientMutationId } }",
        { id: "I_1", b: "x" },
      ],
      [
        "mutation M($id: ID!) { closeIssue(input: { issueId: $id }) { issue { id } } }",
        { id: "I_1" },
      ],
      [BLOCK, { issueId: "I_1", blockingIssueId: "I_4" }],
      [
        "mutation M($a: ID!, $b: ID!) { addSubIssue(input: { issueId: $a, subIssueId: $b }) { issue { id } } }",
        { a: "I_1", b: "I_4" },
      ],
    ];
    const one = filing();
    await withFiling(one, async () => {
      for (const [document, variables] of others)
        expect(await sent(document, variables)).toContain(MANAGED);
      expect(await sent(CREATE, input())).toBeNull();
      one.created("I_4");
      for (const [document, variables] of others)
        expect(await sent(document, variables)).toContain(MANAGED);
    });
  });

  test.each([
    ["an assignee", { assigneeIds: ["U_1"] }, "assigneeIds"],
    ["a board", { projectIds: ["PVT_1"] }, "projectIds"],
    ["a project", { milestoneId: "MI_1" }, "a project"],
    ["a template", { issueTemplate: null }, "issueTemplate"],
  ])("is refused with %s", async (_name, more, named) => {
    expect(await create([], more)).toContain(`it sets ${named}`);
  });

  const AWAY = "it names acme/other, which is not the repository";

  test("is refused when a node it names is in another repository", async () => {
    estate = await managingBoth("other");
    expect(await create([], { parentIssueId: "X_1" })).toContain(AWAY);
  });

  test("is refused for an agent that works for the hub", async () => {
    install({ JIG_MANAGED_WORKER: "1" });
    expect(await create()).toContain("effect-forbidden: ");
  });

  test.each([
    ["GH_HOST", "ghe.example"],
    ["JIG_GITHUB_GRAPHQL_URL", "https://other.example/graphql"],
  ])("is refused when %s sends it to another address", async (name, value) => {
    install({ [name]: value });
    expect(await create()).toContain(`${name} is set`);
  });

  test("is refused when a variable names another repository", async () => {
    estate = await managingBoth("other");
    install({ GH_REPO: "acme/other" });
    expect(await create()).toContain("acme/other");
  });

  test("is refused when nobody can tell who manages the repository", async () => {
    estate = new Estate();
    estate.stated = () => ({
      file: "registries.json",
      registries: [],
      ownersWithoutRegistry: [],
    });
    expect(await create()).toStartWith("authority-unverified: ");
  });

  test("is no surer of that through a text in a pull request", async () => {
    const { branchFiles, nodes } = estate;
    const personal = (ownersWithoutRegistry: object[]) => {
      estate = new Estate({ ownerType: "User" });
      estate.nodes = nodes;
      for (const [path, file] of branchFiles)
        estate.branchFiles.set(path, file);
      estate.pulls = [
        {
          body: `<!-- jig:publication ${"a".repeat(32)} -->\n<!-- jig:hub some-hub -->`,
          head: { ref: "jig/issue-12-2", repo: { id: 1001 } },
        },
      ];
      estate.stated = () => ({
        file: "registries.json",
        registries: [],
        ownersWithoutRegistry: ownersWithoutRegistry as never,
      });
    };
    personal([]);
    for (const labels of [[], ["area:app"]])
      expect(await create(labels)).toContain("says nothing of this owner");
    // Where the operator says that there is no registry, the text takes rights away and gives none.
    personal([{ forgeId: "github.com", owner: "acme", ownerId: "9001" }]);
    expect(await create(["hub:routine"])).toContain("is set by hand only");
    expect(await create(["area:app"])).toBeNull();
  });
});

test("a binding that cannot be read is a doubt, and nothing is filed", async () => {
  const [first = {}, text = {}] = await records({});
  const { branchFiles, nodes } = estate;
  estate = new Estate();
  estate.nodes = nodes;
  for (const [path, file] of branchFiles) estate.branchFiles.set(path, file);
  estate.registry([first, { ...text, "repos/1001.json": "{" }]);
  const refused = await create();
  expect(refused).toStartWith("authority-unverified: ");
  expect(refused).toContain("acme/app: ");
  expect(refused).not.toContain(MANAGED);
});

describe("the labels of a filing", () => {
  const BY_HAND = "is set by hand only";
  const UNLISTED = "is not in the label taxonomy";
  test.each([
    ["hub:routine", BY_HAND],
    ["HUB:Routine", BY_HAND],
    ["start:now", BY_HAND],
    ["go", BY_HAND],
    ["ready-to-build", UNLISTED],
    ["todo", UNLISTED],
    ["area:other", UNLISTED],
    [" area:app ", UNLISTED],
    ["are\u0430:app", UNLISTED],
    ["hub:r\u043eutine", UNLISTED],
    ["hub:routine\u200b", UNLISTED],
    ["hub:\u00a0routine", UNLISTED],
    ["pattern:Bad_Slug", UNLISTED],
  ])("%j is refused", async (label, why) => {
    const one = filing();
    const reason = await create(["area:app", label], {}, one);
    expect(reason).toContain(`the label '${label}' ${why}`);
    expect(one.refusal).toContain(why);
    expect(await create(["hub:note"])).toBeNull();
  });

  test("are judged by the default branch, not by the checkout", async () => {
    writeFileSync(
      join(dir, "label-taxonomy.yaml"),
      TAXONOMY.replace("{ id: app }", "{ id: app }, { id: extra }"),
    );
    writeFileSync(
      join(dir, ".config", "jig.yaml"),
      CONFIG.replace(/by_hand_labels: .*/, "by_hand_labels: []").replace(
        'prefix: "priority: "',
        'labels: { high: "start-it" }',
      ),
    );
    expect(await create(["area:extra"])).toContain(UNLISTED);
    expect(await create(["hub:routine"])).toContain(BY_HAND);
    expect(await create(["start-it"])).toContain(UNLISTED);
  });

  test("a label a facet is written as is refused when a person sets it", async () => {
    estate.branchFiles.set(
      "acme/app:.config/jig.yaml",
      CONFIG.replace('prefix: "priority: "', 'labels: { high: "hub:routine" }'),
    );
    expect(await create(["hub:routine"])).toContain(BY_HAND);
  });

  test("a label a facet is written as has to be in the taxonomy too", async () => {
    expect(await create(["priority: high"])).toContain(UNLISTED);
    estate.branchFiles.set(
      "acme/app:label-taxonomy.yaml",
      TAXONOMY.replace(
        "categories:\n",
        'categories:\n  - { id: priority, prefix: "priority: ", labels: [{ id: high }] }\n',
      ),
    );
    expect(await create(["priority: high"])).toBeNull();
  });

  test("that GitHub does not show refuse", async () => {
    estate.labels = () => [null];
    expect(await create(["area:app"])).toContain("does not show every label");
  });

  test.each([403, 500])(
    "are refused when a file of the default branch is answered with %i",
    async (status) => {
      for (const file of ["label-taxonomy.yaml", ".config/jig.yaml"]) {
        estate.answers.set(
          `repos/acme/app/contents/${file}?ref=main`,
          () => new Response("{}", { status }),
        );
        expect(await create()).toContain("could not be read");
        estate.answers.delete(`repos/acme/app/contents/${file}?ref=main`);
      }
      expect(await create()).toBeNull();
    },
  );

  test("without a taxonomy no label is taken, and an issue without one is filed", async () => {
    estate.branchFiles.delete("acme/app:label-taxonomy.yaml");
    expect(await create(["area:app"])).toContain(UNLISTED);
    expect(await create()).toBeNull();
  });

  test.each([
    [
      "is not there",
      / {2}by_hand_labels: .*\n/,
      "",
      "does not say which labels",
    ],
    ["is empty of a value", /(by_hand_labels:) .*/, "$1", "is not a list"],
    ["is a text", /(by_hand_labels:) .*/, '$1 "hub:routine"', "is not a list"],
    ["is a map", /(by_hand_labels:) .*/, "$1 { hub: true }", "is not a list"],
    ["is a number", /(by_hand_labels:) .*/, "$1 42", "is not a list"],
    ["holds a number", /(by_hand_labels:) .*/, "$1 [123]", "is not a list"],
    ["has an empty entry", '"start:"', '""', "is not a list"],
    ["is misspelt", '"hub:routine"', '"hub:rutine"', "names 'hub:rutine'"],
  ])(
    "no label is taken when the list of those set by hand %s",
    async (_name, from, to, said) => {
      estate.branchFiles.set(
        "acme/app:.config/jig.yaml",
        CONFIG.replace(from, to),
      );
      expect(await create(["area:app"])).toContain(said);
    },
  );

  test("without a label an issue is filed though nothing says which are set by hand", async () => {
    estate.branchFiles.set(
      "acme/app:.config/jig.yaml",
      CONFIG.replace(/ {2}by_hand_labels: .*\n/, ""),
    );
    expect(await create()).toBeNull();
  });

  test("a taxonomy that cannot be read refuses", async () => {
    estate.branchFiles.set("acme/app:label-taxonomy.yaml", "version: [");
    expect(await create()).toContain("fails its check");
    estate.answers.set(
      "repos/acme/app/contents/label-taxonomy.yaml?ref=main",
      () => Response.json({ type: "file", encoding: "none", size: 9 }),
    );
    expect(await create()).toContain("did not arrive whole");
  });
});

describe("where the issue is filed", () => {
  test("has to be where the default branch keeps the issues", async () => {
    estate.branchFiles.set(
      "acme/app:.config/jig.yaml",
      "issue_tracker: { github: { repository: acme/issues } }\n",
    );
    expect(await create()).toContain("does not keep its issues in acme/app");
  });

  test("a checkout with several remotes says which one holds the policy", async () => {
    git(dir, ["remote", "add", "fork", "https://github.com/acme/app.git"]);
    expect(await create()).toContain("jig.policyRemote");
    git(dir, ["config", "jig.policyRemote", "origin"]);
    expect(await create()).toBeNull();
  });

  describe("when the issues are kept in another repository", () => {
    const RULES = "issue_tracker: { by_hand_labels: [] }\n";
    const there = (labels: string[]) =>
      create(labels, {}, new Filing("acme/issues", DRAFT, []));

    beforeEach(async () => {
      estate = await managingBoth("issues");
      estate.nodes = (ids) =>
        ids.map(() => ({
          __typename: "Issue",
          repository: { nameWithOwner: "acme/issues" },
        }));
      estate.branchFiles.set(
        "acme/app:.config/jig.yaml",
        "issue_tracker: { by_hand_labels: [], github: { repository: acme/issues } }\n",
      );
      estate.branchFiles.set("acme/issues:label-taxonomy.yaml", TAXONOMY);
      estate.branchFiles.set("acme/issues:.config/jig.yaml", RULES);
    });

    test("a label has to pass the rules of both", async () => {
      expect(await there(["area:app"])).toBeNull();
      estate.branchFiles.set(
        "acme/issues:.config/jig.yaml",
        'issue_tracker: { by_hand_labels: ["area:app"] }\n',
      );
      expect(await there(["area:app"])).toContain("is set by hand only");
      expect(await there(["hub:note"])).toBeNull();
      estate.branchFiles.set(
        "acme/issues:label-taxonomy.yaml",
        TAXONOMY.replace(", { id: note }", ""),
      );
      expect(await there(["hub:note"])).toContain("not in the label taxonomy");
    });

    test("a label the checkout's repository alone forbids is refused", async () => {
      estate.branchFiles.set(
        "acme/app:label-taxonomy.yaml",
        TAXONOMY.replace(", { id: note }", ""),
      );
      expect(await there(["hub:note"])).toContain(
        "the default branch of acme/app",
      );
    });

    test("each repository's taxonomy is read where its own configuration keeps it", async () => {
      estate.branchFiles.set(
        "acme/issues:.config/jig.yaml",
        "issue_tracker: { by_hand_labels: [], taxonomy: docs/labels.yaml }\n",
      );
      estate.branchFiles.set(
        "acme/issues:docs/labels.yaml",
        TAXONOMY.replace(", { id: note }", ""),
      );
      expect(await there(["area:app"])).toBeNull();
      expect(await there(["hub:note"])).toContain("not in the label taxonomy");
    });

    test.each([
      [".config/jig.yaml", "of acme/issues does not say which labels"],
      ["label-taxonomy.yaml", "is not in the label taxonomy"],
    ])("no label is taken when it has no %s", async (file, why) => {
      estate.branchFiles.delete(`acme/issues:${file}`);
      for (const label of ["hub:routine", "area:app"])
        expect(await there([label])).toContain(why);
      expect(await there([])).toBeNull();
    });
  });
});

describe("the relations of the new issue", () => {
  const blocked: FilingRelation = {
    type: "blocked_by",
    issue: "#1",
    id: "I_1",
  };
  const related: FilingRelation = { type: "related", issue: "#2", id: "I_2" };

  test("are sent once each, from the new issue alone", async () => {
    const one = filing([blocked, related]);
    await withFiling(one, async () => {
      const block = { issueId: "I_4", blockingIssueId: "I_1" };
      const relate = { issueId: "I_4", relatedIssueId: "I_2" };
      expect(await sent(BLOCK, block)).toContain(MANAGED);
      expect(await sent(CREATE, input())).toBeNull();
      one.created("I_4");
      for (const away of [
        { issueId: "I_1", blockingIssueId: "I_4" },
        { issueId: "I_2", blockingIssueId: "I_1" },
        { issueId: "I_4", blockingIssueId: "I_2" },
      ])
        expect(await sent(BLOCK, away)).toContain(MANAGED);
      expect(await sent(BLOCK, block)).toBeNull();
      expect(await sent(BLOCK, block)).toContain(MANAGED);
      expect(await sent(RELATE, relate)).toBeNull();
      expect(await sent(RELATE, relate)).toContain(MANAGED);
    });
    expect(
      await sent(RELATE, { issueId: "I_4", relatedIssueId: "I_2" }),
    ).toContain(MANAGED);
  });

  test("are sent once when asked for twice at the same moment", async () => {
    const one = filing([blocked]);
    const block = { issueId: "I_4", blockingIssueId: "I_1" };
    const answers = await withFiling(one, async () => {
      expect(await sent(CREATE, input())).toBeNull();
      one.created("I_4");
      return Promise.all([sent(BLOCK, block), sent(BLOCK, block)]);
    });
    expect(answers.filter((answer) => answer === null)).toHaveLength(1);
  });

  test.each([
    ["a blocker", { ...blocked, issue: "acme/other#1" }],
    ["a related issue", { ...related, issue: "acme/other#1" }],
  ])(
    "%s in another repository refuses the issue itself",
    async (_name, one) => {
      const reason = await withFiling(filing([one as FilingRelation]), () =>
        sent(CREATE, input()),
      );
      expect(reason).toContain("acme/other#1 is not an issue of acme/app");
    },
  );

  test("a parent in another repository refuses the issue", async () => {
    const away = { ...DRAFT, parent: "acme/other#1" };
    const reason = await withFiling(filing([], away), () =>
      sent(CREATE, input([], { parentIssueId: "I_1" })),
    );
    expect(reason).toContain("acme/other#1 is not an issue of acme/app");
  });
});

test("a repository without a hub is asked for no taxonomy and takes what it took", async () => {
  estate = new Estate();
  estate.registry(await records(UNMANAGED));
  estate.nodes = (ids) =>
    ids.map(() => ({
      __typename: "Issue",
      repository: { nameWithOwner: "acme/app" },
    }));
  expect(await create(["ready-to-build"], { milestoneId: "MI_1" })).toBeNull();
  const routes = estate.fake.requests.map(({ route }) => route);
  expect(routes.filter((route) => route.includes("/contents/"))).toEqual([]);
});
