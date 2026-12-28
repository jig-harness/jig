import { describe, expect, test } from "bun:test";
import {
  checkEpicWithTracker,
  trackerEpicChecker,
} from "../../../../packages/harness/src/skills/followup/lib/epic-check.ts";
import {
  areasFromPlan,
  gatherFacts,
  itemOf,
  parsePrView,
  type FactsDeps,
  type PrView,
} from "../../../../packages/harness/src/skills/followup/lib/facts.ts";
import type { PoolIssue } from "../../../../plugin/shared/tracker/port.ts";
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
  /** A forge that reviews the branches `reviewed` maps to true; one it does not map cannot be read. */
  const forge =
    (reviewed: Record<string, boolean> = {}) =>
    async (name: string): Promise<Outcome<boolean, "unreadable">> => {
      asked.push(name);
      const answer = reviewed[name];
      return answer === undefined
        ? failed("unreadable", "the rules did not read")
        : ok(answer);
    };
  const both = (branch: string) => ok({ integration: branch, policy: branch });

  test("is the pull request's base when the forge reviews it", async () => {
    expect(
      await settlingBranch("next", "main", "main", forge({ next: true })),
    ).toEqual(both("next"));
  });

  test("stays the integration branch when the base takes direct pushes", async () => {
    expect(
      await settlingBranch("layer", "main", "main", forge({ layer: false })),
    ).toEqual(both("main"));
  });

  test("asks the forge nothing for a pull request into the default branch", async () => {
    asked.length = 0;
    expect(await settlingBranch("main", "main", "main", forge())).toEqual(
      both("main"),
    );
    expect(await settlingBranch("main", "next", "main", forge())).toEqual(
      both("main"),
    );
    expect(asked).toEqual([]);
  });

  test("fails when the forge cannot say", async () => {
    expect((await settlingBranch("next", "main", "main", forge())).ok).toBe(
      false,
    );
  });

  test("keeps a configured integration branch the forge reviews", async () => {
    expect(
      await settlingBranch("next", "next", "main", forge({ next: true })),
    ).toEqual(both("next"));
  });

  test("settles into a configured integration branch open to direct pushes under the default branch's settings", async () => {
    const settled = ok({ integration: "next", policy: "main" });
    expect(
      await settlingBranch("next", "next", "main", forge({ next: false })),
    ).toEqual(settled);
    expect(
      await settlingBranch(
        "layer",
        "next",
        "main",
        forge({ next: false, layer: false }),
      ),
    ).toEqual(settled);
  });

  test("fails when the integration branch's rules do not read", async () => {
    expect((await settlingBranch("next", "next", "main", forge())).ok).toBe(
      false,
    );
  });
});

describe("epics in follow-up facts", () => {
  const MERGE = "a".repeat(40);
  const PARENT = "b".repeat(40);
  const values = {
    issue_tracker: {
      adapter: "github",
      github: { repository: "code-org/application" },
    },
  };

  function viewOf(body: string): PrView {
    return {
      number: 1720,
      url: "https://github.com/code-org/application/pull/1720",
      title: "Fix forecast",
      state: "MERGED",
      mergeCommit: { oid: MERGE },
      baseRefName: "main",
      headRefName: "fix-forecast",
      headRefOid: MERGE,
      body,
      labels: [],
      files: [],
      commits: [MERGE],
      closing: [],
    };
  }

  function depsOf(body: string, extra: Partial<FactsDeps> = {}): FactsDeps {
    const runOk = (stdout = "") => ({
      code: 0,
      stdout,
      stderr: "",
      stderrTail: "",
      timedOut: false,
      bufferExceeded: false,
      spawnFailed: false,
    });
    return {
      view: async () => ok(viewOf(body)),
      git: async (args) =>
        args[0] === "rev-list" ? runOk(`${MERGE} ${PARENT}\n`) : runOk(),
      fetch: async () => runOk(),
      areas: async () => ({
        known: true,
        seedAreas: [],
        areas: [],
        postDeploy: [],
      }),
      values,
      remote: "origin",
      policyCommit: MERGE,
      ...extra,
    };
  }

  test("a mid-sentence part-of mention yields no epic and no link", () => {
    const read = itemOf(
      values,
      "**Supersedes the forecast part of #1715.**\n\nCloses #1720\nPart of #1615",
      "fix-forecast",
      "code-org/application",
    );
    expect(read.epics).toEqual(["#1615"]);
    expect(read.links.map((l) => [l.key, l.kind])).toEqual([
      ["#1720", "closes"],
    ]);
  });

  test("keeps verified epics, drops pull requests and non-epic items, and notes unchecked keys", async () => {
    const checked: string[] = [];
    const gathered = await gatherFacts(
      1720,
      "main",
      depsOf(
        [
          "**Supersedes the forecast part of #1715.**",
          "",
          "Closes #1720",
          "Part of #1615",
          "Part of #1716",
          "Part of #1717",
          "Part of #1718",
        ].join("\n"),
        {
          checkEpic: async (key: string) => {
            checked.push(key);
            if (key === "#1615") return { status: "epic" };
            if (key === "#1716") return { status: "not-issue" };
            if (key === "#1717") return { status: "not-epic" };
            return { status: "unchecked", reason: "tracker unreachable" };
          },
        } as Partial<FactsDeps>,
      ),
    );
    expect(gathered.ok).toBe(true);
    if (!gathered.ok) return;
    expect(checked).toEqual(["#1615", "#1716", "#1717", "#1718"]);
    expect(gathered.value.epics).toEqual(["#1615", "#1718"]);
    expect(gathered.value.links?.map((l) => [l.key, l.kind])).toEqual([
      ["#1720", "closes"],
      ["#1717", "contributes"],
    ]);
    expect(gathered.value.notes).toEqual([
      expect.stringMatching(/#1718.*not checked.*tracker unreachable/i),
    ]);
  });

  test("a pull request that Part of names is no link, whatever else names it", async () => {
    const gathered = await gatherFacts(
      1720,
      "main",
      depsOf("Part of #12\nCloses #12\nCloses #13", {
        view: async () =>
          ok({
            ...viewOf("Part of #12\nCloses #12\nCloses #13"),
            title: "Fix forecast, refs #12",
            headRefName: "feature/12-forecast",
            closing: [{ number: 12, repository: "code-org/application" }],
          }),
        values: {
          ...values,
          pull_requests: { branch_name: "feature/{key}-{slug}" },
        },
        checkEpic: async () => ({ status: "not-issue" }),
      }),
    );
    expect(gathered.ok).toBe(true);
    if (!gathered.ok) return;
    expect(gathered.value.epics).toEqual([]);
    expect(gathered.value.links?.map((l) => [l.key, l.kind])).toEqual([
      ["#13", "closes"],
    ]);
    expect(gathered.value.items).toEqual([
      { key: "#13", source: "description" },
    ]);
  });

  test("keeps a candidate epic and notes it when the tracker check is unavailable or throws", async () => {
    const thrown = await gatherFacts(
      1720,
      "main",
      depsOf("Part of #1615", {
        checkEpic: async () => {
          throw new Error("rate limit exceeded");
        },
      } as Partial<FactsDeps>),
    );
    expect(thrown.ok).toBe(true);
    if (!thrown.ok) return;
    expect(thrown.value.epics).toEqual(["#1615"]);
    expect(thrown.value.notes).toEqual([
      expect.stringMatching(/#1615.*not checked.*rate limit exceeded/i),
    ]);

    const missing = await gatherFacts(1720, "main", depsOf("Part of #1615"));
    expect(missing.ok).toBe(true);
    if (!missing.ok) return;
    expect(missing.value.epics).toEqual(["#1615"]);
    expect(missing.value.notes).toEqual([
      expect.stringMatching(/#1615.*not checked/i),
    ]);
  });

  test("does not query the tracker when no line declares Part of", async () => {
    const checked: string[] = [];
    const gathered = await gatherFacts(
      1720,
      "main",
      depsOf("**Supersedes the forecast part of #1715.**\n\nCloses #1720", {
        checkEpic: async (key) => {
          checked.push(key);
          return { status: "epic" };
        },
      }),
    );
    expect(gathered.ok).toBe(true);
    if (!gathered.ok) return;
    expect(checked).toEqual([]);
    expect(gathered.value.epics).toEqual([]);
    expect(gathered.value.notes).toEqual([]);
  });

  test("classifies tracker poolIssue answers for candidate epics", async () => {
    const issue = (over: Partial<PoolIssue>): PoolIssue => ({
      identifier: "#1615",
      title: "Epic",
      url: null,
      priority: 0,
      type: null,
      size: null,
      createdAt: "2026-01-01T00:00:00Z",
      state: { id: "open", name: "open", type: "unstarted" },
      assignee: null,
      labels: [],
      isEpic: false,
      hasOpenChildren: false,
      truncated: [],
      ...over,
    });
    expect(
      await checkEpicWithTracker({ poolIssue: async () => null }, "#1715"),
    ).toEqual({ status: "not-issue" });
    expect(
      await checkEpicWithTracker(
        { poolIssue: async () => issue({ isEpic: true }) },
        "#1615",
      ),
    ).toEqual({ status: "epic" });
    expect(
      await checkEpicWithTracker(
        { poolIssue: async () => issue({ isEpic: false }) },
        "#1717",
      ),
    ).toEqual({ status: "not-epic" });
    expect(
      await checkEpicWithTracker(
        {
          poolIssue: async () =>
            issue({ isEpic: false, truncated: ["labels"] }),
        },
        "#1718",
      ),
    ).toMatchObject({
      status: "unchecked",
      reason: expect.stringContaining("truncated"),
    });
    expect(
      await checkEpicWithTracker(
        {
          poolIssue: async () => {
            throw new Error("forbidden");
          },
        },
        "#1719",
      ),
    ).toEqual({ status: "unchecked", reason: "forbidden" });
    const badConfig = trackerEpicChecker(
      { issue_tracker: { adapter: "unknown-tracker" } },
      process.cwd(),
    );
    expect(await badConfig("#1615")).toMatchObject({ status: "unchecked" });
  });
});
