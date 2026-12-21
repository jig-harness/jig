import { describe, expect, test } from "bun:test";
import {
  areasFromPlan,
  itemOf,
  parsePrView,
} from "../../../../packages/harness/src/skills/followup/lib/facts.ts";
import { settlingBranch } from "../../../../packages/harness/src/skills/followup/lib/integration.ts";
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";

describe("change-area plan facts", () => {
  test("refuses a parseable but incomplete plan", () => {
    expect(areasFromPlan("{}", "plan")).toMatchObject({ known: false });
  });

  test("keeps a complete plan", () => {
    expect(
      areasFromPlan(
        JSON.stringify({
          seedAreas: ["plugin"],
          areas: ["plugin"],
          postDeploy: [{ area: "plugin", action: "none" }],
        }),
        "plan",
      ),
    ).toEqual({
      known: true,
      seedAreas: ["plugin"],
      areas: ["plugin"],
      postDeploy: [{ area: "plugin", action: "none" }],
    });
  });
});

describe("the items a merge closes", () => {
  const values = { issue_tracker: { adapter: "github" } };

  test("a batch keeps every closing key, in order and once each", () => {
    const read = itemOf(values, "Closes #12\nCloses #15\nCloses #12", "batch");
    expect(read.items.map((i) => i.key)).toEqual(["#12", "#15"]);
    expect(read.item).toEqual(read.items[0] ?? null);
  });

  const linear = (issueLink: string) => ({
    issue_tracker: { adapter: "linear", team: "ENG" },
    pull_requests: { issue_link: issueLink },
  });
  const github = (repository: string, issueLink: string) => ({
    issue_tracker: { adapter: "github", github: { repository } },
    pull_requests: { issue_link: issueLink },
  });
  const keysOf = (
    config: Record<string, unknown>,
    body: string,
    branch: string,
    repository?: string,
  ) => itemOf(config, body, branch, repository).items.map((item) => item.key);
  const inventory = (...rows: string[]) => [
    "| Issue | Commits | What changed |",
    "| --- | --- | --- |",
    ...rows,
  ];

  test.each([
    {
      name: "a refs-policy batch reads only issue-link lines",
      link: "refs",
      body: "Related context: Refs ENG-99\nRefs: ENG-12, ENG-13",
      keys: ["ENG-12", "ENG-13"],
    },
    {
      name: "does not treat reference prose or the branch's key as a transition target when the configured issue-link policy differs",
      link: "closes",
      body: "Refs ENG-99",
      keys: [],
    },
    {
      name: "does not treat reference prose or the branch's key as a transition target when issue links are disabled",
      link: "none",
      body: "Refs ENG-99",
      keys: [],
    },
  ])("$name", ({ link, body, keys }) => {
    expect(keysOf(linear(link), body, "eng-12-batch")).toEqual([...keys]);
  });

  test("keeps refs rows from a work-batch inventory after its link policy changes", () => {
    const body = inventory(
      "| Refs ENG-12 | `abc1234` | Keeps the table's inventory |",
      "| Refs ENG-13 | `def5678` | Preserves every batch member |",
    ).join("\n");
    for (const issueLink of ["closes", "none"]) {
      expect(keysOf(linear(issueLink), body, "eng-12-batch")).toEqual([
        "ENG-12",
        "ENG-13",
      ]);
    }
  });

  test("reads only visible issue cells from a work-batch inventory", () => {
    const body = [
      "```markdown",
      ...inventory("| Refs ENG-99 | `abc1234` | An example |"),
      "```",
      "<!--",
      ...inventory("| Refs ENG-98 | `abc1234` | Another example |"),
      "-->",
      ...inventory("| Refs ENG-12 | `abc1234` | Refs ENG-97 for context |"),
    ].join("\n");
    expect(keysOf(linear("closes"), body, "eng-12-batch")).toEqual(["ENG-12"]);
  });

  test.each([
    {
      name: "a refs-policy batch reads qualified GitHub issue-link lines",
      tracker: "tracker-org/issues",
      link: "refs",
      body: ["Refs tracker-org/issues#12, tracker-org/issues#13"],
    },
    {
      name: "reads closing and reference links independently in another GitHub issue repository",
      tracker: "tracker-org/issues",
      link: "refs",
      body: [
        "Closes tracker-org/issues#12",
        "Refs tracker-org/issues#13",
        "Refs #14",
      ],
    },
    {
      name: "does not treat reference links as transition targets for a GitHub tracker using closes",
      tracker: "code-org/application",
      link: "closes",
      body: [
        "Closes #12",
        "Closes code-org/application#13",
        "Refs #14, code-org/application#15",
      ],
    },
  ])("$name", ({ tracker, link, body }) => {
    expect(
      keysOf(
        github(tracker, link),
        body.join("\n"),
        "12-batch",
        "code-org/application",
      ),
    ).toEqual(["#12", "#13"]);
  });
});

describe("the forge's closing references", () => {
  const view = (extra: Record<string, unknown>) =>
    JSON.stringify({ number: 7, state: "MERGED", ...extra });

  test("reads each closing reference with its repository", () => {
    const read = parsePrView(
      view({
        closingIssuesReferences: [
          {
            number: 12,
            repository: { name: "application", owner: { login: "code-org" } },
          },
        ],
      }),
    );
    expect(read?.closing).toEqual([
      { number: 12, repository: "code-org/application" },
    ]);
  });

  test("an answer without them, or with one that does not read, is unreadable", () => {
    expect(parsePrView(view({}))?.closing).toBeNull();
    expect(
      parsePrView(view({ closingIssuesReferences: [{ number: 12 }] }))?.closing,
    ).toBeNull();
  });
});

describe("the branch a follow-up settles into", () => {
  const asked: string[] = [];
  const forge = (
    branch: string | null,
    reviewed: Record<string, boolean | null> = {},
  ) => ({
    policy: async (): Promise<Outcome<{ branch: string }, "unreadable">> => {
      asked.push(branch ?? "unreadable");
      return branch === null
        ? failed("unreadable", "the rules did not read")
        : ok({ branch });
    },
    reviewed: async (name: string): Promise<Outcome<boolean, "unreadable">> => {
      asked.push(`rules:${name}`);
      const answer = reviewed[name];
      return answer === null || answer === undefined
        ? failed("unreadable", "the rules did not read")
        : ok(answer);
    },
  });

  test("is the pull request's base when the forge names it the policy branch", async () => {
    expect(await settlingBranch("next", "main", "main", forge("next"))).toEqual(
      ok({ integration: "next", policy: "next" }),
    );
  });

  test("stays the integration branch when the base takes direct pushes", async () => {
    expect(
      await settlingBranch("layer", "main", "main", forge("main")),
    ).toEqual(ok({ integration: "main", policy: "main" }));
  });

  test("asks the forge nothing for a pull request into the default branch", async () => {
    asked.length = 0;
    expect(await settlingBranch("main", "main", "main", forge("next"))).toEqual(
      ok({ integration: "main", policy: "main" }),
    );
    expect(asked).toEqual([]);
  });

  test("fails when the forge cannot say", async () => {
    expect((await settlingBranch("next", "main", "main", forge(null))).ok).toBe(
      false,
    );
  });

  test("keeps a configured integration branch the forge reviews", async () => {
    expect(
      await settlingBranch(
        "next",
        "next",
        "main",
        forge("main", { next: true }),
      ),
    ).toEqual(ok({ integration: "next", policy: "next" }));
  });

  test("settles into a configured integration branch open to direct pushes under the default branch's settings", async () => {
    expect(
      await settlingBranch(
        "next",
        "next",
        "main",
        forge("main", { next: false }),
      ),
    ).toEqual(ok({ integration: "next", policy: "main" }));
    expect(
      await settlingBranch(
        "layer",
        "next",
        "main",
        forge("main", { next: false }),
      ),
    ).toEqual(ok({ integration: "next", policy: "main" }));
  });

  test("fails when the integration branch's rules do not read", async () => {
    expect(
      (await settlingBranch("next", "next", "main", forge("main"))).ok,
    ).toBe(false);
  });
});
