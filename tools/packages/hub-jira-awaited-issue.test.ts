// Scope: a listed author's merge that names an unread Jira issue waits for it,
// reads it from Jira (also beside Linear, and after a Jira project rename),
// respects holds on it, and spaces out failed lookups like Linear (#5371).
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHarness,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createSourceRefresher,
  issueTarget,
} from "../../packages/hub/src/intake/index.ts";
import {
  createAdoptions,
  logAdoption,
} from "../../packages/hub/src/program/adoptions.ts";
import { buildJiraSource } from "../../packages/hub/src/program/jira-source.ts";
import { breakerRegistry } from "../../packages/hub/src/program/source-breakers.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import { createTakeOver } from "../../packages/hub/src/program/take-over.ts";
import { AUTHORS, botMerge, never } from "./hub-adoption-fixture.ts";
import {
  LINEAR_PARTITION,
  OWNER_ID,
  REPO_ID,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import {
  JIRA_INSTANCE,
  JIRA_PARTITION,
  jiraConfig,
  jiraTime,
  PROJECT_ID,
  status,
} from "./hub-jira-fixture.ts";
import {
  linearAnswer,
  linearIssue,
  list,
  PULL,
  pullAnswer,
  pullsAnswer,
  REPOSITORY,
  success,
} from "./hub-read-fixture.ts";
import { sourcesConfig } from "./hub-sources-fixture.ts";
import {
  openTakeover,
  PULL_WORK,
  show,
  type Shown,
} from "./hub-takeover-fixture.ts";

const JIRA_ISSUE_ID = "20042";
const JIRA_ISSUE = `issue:${JIRA_INSTANCE}:${PROJECT_ID}:${JIRA_ISSUE_ID}`;
const LINEAR_ISSUE = `issue:${WORKSPACE}:${TEAM}:issue-42`;
const JIRA_TARGET = {
  partition: JIRA_PARTITION,
  target: issueTarget(PROJECT_ID, JIRA_ISSUE_ID),
};

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

interface MockJiraIssue {
  readonly id: string;
  readonly key: string;
  readonly projectId: string;
  readonly projectKey: string;
  readonly labels: readonly string[];
  readonly updatedMs: number;
}

function makeJiraIssue(overrides: Partial<MockJiraIssue> = {}): MockJiraIssue {
  return {
    id: JIRA_ISSUE_ID,
    key: "PROJ-42",
    projectId: PROJECT_ID,
    projectKey: "PROJ",
    labels: [],
    updatedMs: 1_765_880_000_000,
    ...overrides,
  };
}

function toJiraPayload(issue: MockJiraIssue) {
  return {
    id: issue.id,
    key: issue.key,
    fields: {
      project: { id: issue.projectId, key: issue.projectKey },
      summary: `Jira ${issue.key}`,
      status: status("new"),
      resolution: null,
      resolutiondate: null,
      statuscategorychangedate: null,
      issuetype: { id: "10002", name: "Task", subtask: false },
      priority: { id: "3", name: "Medium" },
      labels: [...issue.labels],
      assignee: null,
      issuelinks: [],
      updated: jiraTime(issue.updatedMs),
    },
  };
}

const numberedLinear = (key = "ENG", ...ids: readonly string[]) =>
  success({
    organization: { id: WORKSPACE },
    team: { id: TEAM, key, issues: { nodes: ids.map((id) => ({ id })) } },
  });

async function openJiraAdoption(
  options: { withLinear?: boolean; projectKey?: string } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "jig-jira-awaited-"));
  directories.push(cwd);
  const teamRepositories = options.withLinear
    ? new Map([[TEAM, String(REPO_ID)]])
    : undefined;
  const on = await openTakeover({
    takeOverAuthors: AUTHORS,
    ...(teamRepositories ? { teamRepositories } : {}),
  });
  expect((await on.store().addPartition(JIRA_PARTITION)).ok).toBe(true);
  if (options.withLinear)
    expect((await on.store().addPartition(LINEAR_PARTITION)).ok).toBe(true);

  const jiraRequests: string[] = [];
  const jiraState = {
    projectKey: options.projectKey ?? "PROJ",
    issues: new Map<string, MockJiraIssue>(),
    /** Aliases such as an old project key before rename: `"PROJ-42" -> issue`. */
    aliases: new Map<string, MockJiraIssue>(),
    override: undefined as ((path: string) => Response | undefined) | undefined,
  };

  const config = readSources({
    ...sourcesConfig(cwd),
    jira: {
      ...jiraConfig(join(cwd, "jira-token")),
      projects: {
        [PROJECT_ID]: {
          key: options.projectKey ?? "PROJ",
          repositoryId: String(REPO_ID),
        },
      },
    },
  });
  const harness = createHarness({ capacity: 500 });
  const clock = {
    ...harness.clock,
    wallMs: on.scratch.clock.now,
    sleep: async () => "elapsed" as const,
  };
  const governed = {
    ...harness,
    clock,
    registry: breakerRegistry(config),
  };
  const built = buildJiraSource({
    http: {
      clock,
      budget: harness.budget,
      store: harness.store,
      requestId: () => uniqueRequestId("jira-awaited"),
      fetch: async (url) => {
        const path = new URL(url).pathname.replace(/^.*\/rest\/api\/3/, "");
        jiraRequests.push(path);
        const overridden = jiraState.override?.(path);
        if (overridden) return overridden;
        if (path === `/project/${PROJECT_ID}`)
          return Response.json({ id: PROJECT_ID, key: jiraState.projectKey });
        const match = /^\/issue\/([^/]+)$/.exec(path);
        if (match) {
          const lookup = decodeURIComponent(match[1] ?? "");
          const found =
            jiraState.issues.get(lookup) ??
            jiraState.aliases.get(lookup) ??
            [...jiraState.issues.values()].find((i) => i.key === lookup);
          return found
            ? Response.json(toJiraPayload(found))
            : Response.json({ errorMessages: ["Not found"] }, { status: 404 });
        }
        return Response.json({ errorMessages: ["Not found"] }, { status: 404 });
      },
    },
    governed,
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    config,
    token: () => () => "jira-token-1",
  });

  const jiraRefresher = createSourceRefresher({
    storage: on.store(),
    readers: built.readers,
    nowMs: clock.wallMs,
    onDefect: () => undefined,
  });
  const refresher = {
    ...on.reads.refresher,
    refresh: (...args: Parameters<typeof on.reads.refresher.refresh>) =>
      args[0].partition === JIRA_PARTITION
        ? jiraRefresher.refresh(...args)
        : on.reads.refresher.refresh(...args),
    refreshUnmoved: (
      ...args: Parameters<typeof on.reads.refresher.refreshUnmoved>
    ) =>
      args[0].partition === JIRA_PARTITION
        ? jiraRefresher.refreshUnmoved(...args)
        : on.reads.refresher.refreshUnmoved(...args),
  };

  const linear = options.withLinear
    ? {
        organizationId: WORKSPACE,
        teams: [{ teamId: TEAM, repository: REPOSITORY }],
        issueNumbered: on.reads.linear.issueNumbered,
      }
    : undefined;
  const source = {
    ...on.source,
    refresher,
    ...(linear ? { linear } : {}),
    jira: built.issues,
  };
  const told: string[] = [];
  const log = logAdoption({ log: () => undefined });
  on.reads.answer("JigMergedPulls", () => pullsAnswer([]));
  const storage = on.store();
  const look = createAdoptions({
    storage,
    clock,
    source,
    takeOver: createTakeOver({ storage, clock, source }),
    onAnswer: (workId, refused, holders) => {
      log(workId, refused, holders);
      told.push(
        `${workId} ${refused?.code ?? "taken"}${holders?.length ? ` by ${holders.join(" ")}` : ""}`,
      );
    },
  });

  return Object.assign(on, {
    told,
    jiraState,
    jiraRequests,
    jiraRefresher,
    look: () => look(never),
    isTaken: (workId = PULL_WORK) => on.store().isTakenOver(workId),
    issueOf: (workId = PULL_WORK) =>
      on.store().adoptedMergeSource(workId)?.issue,
    async sees(shown: Shown) {
      on.reads.answer("JigPull", () => pullAnswer({ ...shown.more }));
      await on.reads.refresher.refresh(PULL);
      await on.read(shown);
      await look(never);
    },
    async seesPull(number: number, more: Record<string, unknown>) {
      const target = {
        partition: PULL.partition,
        target: `["pull",${number}]`,
      };
      on.reads.answer("JigPull", () => pullAnswer({ number, ...more }));
      await on.reads.refresher.refresh(target);
      on.scratch.advance(5_000);
      show(on.reads, { more: { number, ...more } });
      await on.reads.refresher.refresh(target);
      await look(never);
    },
    putJira(issue: MockJiraIssue, ...oldKeys: readonly string[]) {
      jiraState.issues.set(issue.id, issue);
      for (const oldKey of oldKeys) jiraState.aliases.set(oldKey, issue);
    },
    askedJira: (path: string) =>
      jiraRequests.filter((one) => one === path).length,
    listsMerge(more: Record<string, unknown>) {
      on.reads.answer("JigMergedPulls", () =>
        success({
          repository: {
            databaseId: REPO_ID,
            owner: { databaseId: OWNER_ID },
            pullRequests: list([{ number: 7, ...more }]),
          },
        }),
      );
      on.reads.answer("JigPull", () => pullAnswer(more));
      show(on.reads, { more });
    },
    askedLinear: (operation: string) =>
      on.reads.requests.filter((one) => one.operation === operation).length,
  });
}

test("a merge that names an unread Jira issue waits, reads it from Jira, follows up for it, and respects a hold", async () => {
  await using on = await openJiraAdoption();
  await on.look();
  // Jira does not have PROJ-42 yet (404 for issue, 200 for project).
  const more = {
    ...botMerge(on.at(60)),
    title: "Do it (PROJ-42)",
    updatedAt: on.at(60),
  };
  on.listsMerge(more);
  on.scratch.advance(300_000);
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.followups()).toEqual([]);
  expect(on.told).toEqual([`${PULL_WORK} issue-unread`]);
  expect(on.askedJira("/issue/PROJ-42")).toBe(1);

  // Jira now has PROJ-42 with a hold label.
  on.putJira(makeJiraIssue({ labels: ["jig:hold"] }));
  for (let poll = 0; poll < 3; poll += 1) {
    on.scratch.advance(300_000);
    await on.look();
  }
  expect(on.issueOf()).toBe(JIRA_ISSUE);
  expect(on.followups()).toEqual([]);

  // Removing the hold and refreshing releases the follow-up.
  on.putJira(makeJiraIssue({ labels: [], updatedMs: 1_765_880_060_000 }));
  on.scratch.advance(1_000);
  expect((await on.jiraRefresher.refresh(JIRA_TARGET)).kind).toBe("refreshed");
  expect(on.followups()).toEqual([PULL_WORK]);
});

test("the Hub reads an unread Jira issue named in the branch before adopting the merge", async () => {
  await using on = await openJiraAdoption();
  await on.look();
  on.putJira(makeJiraIssue());
  await on.sees({
    more: { ...botMerge(on.at(1)), headRefName: "proj-42-do-it" },
  });
  expect(on.issueOf()).toBe(JIRA_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.askedJira("/issue/PROJ-42")).toBe(1);
});

test("with Linear and Jira both serving the repository, each is asked and UTF-8 stops no merge once both name their keys", async () => {
  await using on = await openJiraAdoption({ withLinear: true });
  await on.look();
  on.reads.answer("JigLinearIssueNumber", () => numberedLinear("ENG"));
  await on.sees({
    more: { ...botMerge(on.at(1)), title: "Read UTF-8 and SHA-256" },
  });
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.issueOf()).toBe(PULL_WORK.replace("pull:", "issue:"));
  expect(on.askedLinear("JigLinearIssueNumber")).toBe(1);
  expect(on.askedJira("/issue/UTF-8")).toBe(1);
  expect(on.askedJira(`/project/${PROJECT_ID}`)).toBe(1);
});

test("with Linear and Jira both serving the repository, a merge waits until Jira also answers, and each tracker resolves its own keys", async () => {
  await using on = await openJiraAdoption({ withLinear: true });
  await on.look();
  on.reads.answer("JigLinearIssueNumber", ({ variables }) =>
    variables.number === 42
      ? numberedLinear("ENG", "issue-42")
      : numberedLinear("ENG"),
  );
  on.reads.answer("JigLinearIssue", () => linearAnswer(linearIssue()));
  // Jira gives no whole answer on the first look, so UTF-8 must wait even though Linear answered.
  on.jiraState.override = () =>
    Response.json({ errorMessages: ["Hidden"] }, { status: 404 });
  on.listsMerge({
    ...botMerge(on.at(60)),
    title: "Read UTF-8",
    updatedAt: on.at(60),
  });
  on.scratch.advance(300_000);
  await on.look();
  expect(on.isTaken()).toBe(false);
  expect(on.askedLinear("JigLinearIssueNumber")).toBe(1);
  expect(on.askedJira("/issue/UTF-8")).toBe(1);

  // Jira answers again; after the 10-minute backoff, UTF-8 is adopted for the pull request.
  on.jiraState.override = undefined;
  for (let poll = 0; poll < 3; poll += 1) {
    on.scratch.advance(300_000);
    await on.look();
  }
  expect(on.issueOf()).toBe(PULL_WORK.replace("pull:", "issue:"));
  expect(on.followups()).toEqual([PULL_WORK]);

  // Subsequent Linear and Jira merges each resolve to their own tracker issue.
  const linearPr = 8;
  const jiraPr = 9;
  const linearWork = PULL_WORK.replace(/\d+$/, String(linearPr));
  const jiraWork = PULL_WORK.replace(/\d+$/, String(jiraPr));
  on.putJira(makeJiraIssue({ id: "20043", key: "PROJ-43" }));
  on.reads.answer("JigMergedPulls", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        owner: { databaseId: OWNER_ID },
        pullRequests: list([]),
      },
    }),
  );
  await on.seesPull(linearPr, {
    ...botMerge(on.at(1)),
    title: "Fix ENG-42",
  });
  await on.seesPull(jiraPr, {
    ...botMerge(on.at(2)),
    title: "Fix PROJ-43",
  });
  expect(on.issueOf(linearWork)).toBe(LINEAR_ISSUE);
  expect(on.issueOf(jiraWork)).toBe(
    `issue:${JIRA_INSTANCE}:${PROJECT_ID}:20043`,
  );
});

test("after a rename of the Jira project, old aliases, held issues, and post-rename keys all settle cleanly", async () => {
  await using on = await openJiraAdoption();
  await on.look();
  // Jira renamed project 10001 from PROJ (configured) to NEW; old key PROJ-42
  // still resolves to the renamed issue NEW-42.
  on.jiraState.projectKey = "NEW";
  on.putJira(makeJiraIssue({ key: "NEW-42", projectKey: "NEW" }), "PROJ-42");
  await on.sees({
    more: { ...botMerge(on.at(1)), title: "Do it (PROJ-42)" },
  });
  // Jira found and refreshed the issue, and the merge adopted it via the alias.
  expect(
    on.store().sourceItem(JIRA_PARTITION, JIRA_TARGET.target)?.issueKey,
  ).toBe("NEW-42");
  expect(on.issueOf()).toBe(JIRA_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.told).toEqual([`${PULL_WORK} taken`]);

  // A held renamed issue named by its old key is adopted and held with no follow-up.
  const heldPr = 10;
  const heldWork = PULL_WORK.replace(/\d+$/, String(heldPr));
  on.putJira(
    makeJiraIssue({
      id: "20043",
      key: "NEW-43",
      projectKey: "NEW",
      labels: ["jig:hold"],
    }),
    "PROJ-43",
  );
  await on.seesPull(heldPr, {
    ...botMerge(on.at(2)),
    title: "Hold it (PROJ-43)",
  });
  expect(on.issueOf(heldWork)).toBe(
    `issue:${JIRA_INSTANCE}:${PROJECT_ID}:20043`,
  );
  expect(on.followups()).toEqual([PULL_WORK]);

  // Text such as UTF-8 still stops no merge after the rename.
  const utfWork = PULL_WORK.replace(/\d+$/, "8");
  await on.seesPull(8, { ...botMerge(on.at(3)), title: "Read UTF-8" });
  expect(on.issueOf(utfWork)).toBe(utfWork.replace("pull:", "issue:"));

  // An unread issue created after the rename (no PROJ-44 alias) is read under NEW-44.
  const newWork = PULL_WORK.replace(/\d+$/, "9");
  on.putJira(makeJiraIssue({ id: "20044", key: "NEW-44", projectKey: "NEW" }));
  await on.seesPull(9, { ...botMerge(on.at(4)), title: "Do it (NEW-44)" });
  expect(on.issueOf(newWork)).toBe(
    `issue:${JIRA_INSTANCE}:${PROJECT_ID}:20044`,
  );
  expect(on.followups()).toContain(newWork);
});

test("failed Jira answers are asked again after 10 minutes, then ever more rarely", async () => {
  await using on = await openJiraAdoption();
  await on.look();
  on.jiraState.override = () =>
    Response.json({ errorMessages: ["Hidden"] }, { status: 404 });
  on.listsMerge({
    ...botMerge(on.at(60)),
    title: "Do it (PROJ-42)",
    updatedAt: on.at(60),
  });
  // Five hours of listings, one every five minutes.
  for (let poll = 0; poll <= 60; poll += 1) {
    on.scratch.advance(300_000);
    await on.look();
  }
  expect(on.askedJira("/issue/PROJ-42")).toBe(5);
  expect(on.isTaken()).toBe(false);
  expect(on.told).toEqual([`${PULL_WORK} issue-unread`]);
});

test("a Jira project key with an underscore is parsed whole and awaited", async () => {
  await using on = await openJiraAdoption({ projectKey: "PROJ_ONE" });
  await on.look();
  on.putJira(
    makeJiraIssue({
      key: "PROJ_ONE-42",
      projectKey: "PROJ_ONE",
      labels: ["jig:hold"],
    }),
  );
  await on.sees({
    more: { ...botMerge(on.at(1)), title: "Do it (PROJ_ONE-42)" },
  });
  expect(on.issueOf()).toBe(JIRA_ISSUE);
  expect(on.followups()).toEqual([]);
  expect(on.askedJira("/issue/PROJ_ONE-42")).toBe(1);

  // Near-miss: a suffix fragment after an underscore is not the project key.
  const nearMiss = PULL_WORK.replace(/\d+$/, "8");
  await on.seesPull(8, { ...botMerge(on.at(2)), title: "Do it (ONE-42)" });
  expect(on.issueOf(nearMiss)).toBe(nearMiss.replace("pull:", "issue:"));
});

const underscoreCaseGroups = (prefix: string) =>
  [
    [
      "branch middle",
      [
        // First case runs before the tracker has answered.
        { number: 42, more: { headRefName: `fix_${prefix}-42-details` } },
        { number: 43, more: { headRefName: `fix/${prefix}-43_details` } },
        { number: 44, more: { headRefName: `fix_${prefix}-44_details` } },
      ],
    ],
    [
      "branch start",
      [
        { number: 45, more: { headRefName: `_${prefix}-45` } },
        { number: 46, more: { headRefName: `${prefix}-46_details` } },
        { number: 47, more: { headRefName: `_${prefix}-47_details` } },
      ],
    ],
    [
      "branch end",
      [
        { number: 48, more: { headRefName: `fix_${prefix}-48` } },
        { number: 49, more: { headRefName: `fix/${prefix}-49_` } },
        { number: 50, more: { headRefName: `fix/_${prefix}-50_` } },
      ],
    ],
    [
      "title",
      [
        { number: 51, more: { title: `_${prefix}-51` } },
        { number: 52, more: { title: `fix_${prefix}-52 details` } },
        { number: 53, more: { title: `${prefix}-53_details` } },
        { number: 54, more: { title: `_${prefix}-54_` } },
        { number: 55, more: { title: `fix_${prefix}-55_details` } },
      ],
    ],
  ] as const;

for (const projectKey of ["PROJ_ONE", "PROJ"]) {
  for (const [place, cases] of underscoreCaseGroups(projectKey)) {
    test(`with Jira on (${projectKey}), underscores around keys in ${place} still find held Jira issues`, async () => {
      await using on = await openJiraAdoption({ projectKey });
      await on.look();
      for (const { number } of cases) {
        on.putJira(
          makeJiraIssue({
            id: String(20_000 + number),
            key: `${projectKey}-${number}`,
            projectKey,
            labels: ["jig:hold"],
          }),
        );
      }

      for (const [index, { number, more }] of cases.entries()) {
        const pr = 7 + index;
        const workId = PULL_WORK.replace(/\d+$/, String(pr));
        await on.seesPull(pr, { ...botMerge(on.at(1)), ...more });
        expect({
          workId,
          more,
          issue: on.issueOf(workId),
          followups: on.followups(),
        }).toEqual({
          workId,
          more,
          issue: `issue:${JIRA_INSTANCE}:${PROJECT_ID}:${20_000 + number}`,
          followups: [],
        });
      }

      if (projectKey === "PROJ_ONE" && place === "title") {
        const nearMissPr = 7 + cases.length;
        const nearMiss = PULL_WORK.replace(/\d+$/, String(nearMissPr));
        await on.seesPull(nearMissPr, {
          ...botMerge(on.at(1)),
          title: "Do it (ONE-56)",
        });
        expect(on.issueOf(nearMiss)).toBe(nearMiss.replace("pull:", "issue:"));
      }
    });
  }
}

test("with Linear and Jira (underscore key) both on, underscore-delimited keys resolve to each tracker", async () => {
  await using on = await openJiraAdoption({
    withLinear: true,
    projectKey: "PROJ_ONE",
  });
  await on.look();
  on.reads.answer("JigLinearIssueNumber", ({ variables }) => {
    const number = Number(variables.number);
    return number === 42 || number === 43
      ? numberedLinear("ENG", `issue-${number}`)
      : numberedLinear("ENG");
  });
  on.reads.answer("JigLinearIssue", ({ variables }) => {
    const id = String(variables.issue);
    const number = id.replace(/^issue-/, "");
    return linearAnswer(
      linearIssue({
        id,
        identifier: `ENG-${number}`,
        url: `https://tracker.example/issue/ENG-${number}`,
        labels: list([{ name: "jig:hold" }]),
      }),
    );
  });
  for (const number of [44, 45]) {
    on.putJira(
      makeJiraIssue({
        id: String(20_000 + number),
        key: `PROJ_ONE-${number}`,
        projectKey: "PROJ_ONE",
        labels: ["jig:hold"],
      }),
    );
  }

  const mixed = [
    {
      pr: 7,
      more: { headRefName: "fix_ENG-42-details" },
      issue: `issue:${WORKSPACE}:${TEAM}:issue-42`,
    },
    {
      pr: 8,
      more: { title: "_ENG-43_" },
      issue: `issue:${WORKSPACE}:${TEAM}:issue-43`,
    },
    {
      pr: 9,
      more: { headRefName: "fix_PROJ_ONE-44_details" },
      issue: `issue:${JIRA_INSTANCE}:${PROJECT_ID}:20044`,
    },
    {
      pr: 10,
      more: { title: "_PROJ_ONE-45_" },
      issue: `issue:${JIRA_INSTANCE}:${PROJECT_ID}:20045`,
    },
  ];
  for (const { pr, more, issue } of mixed) {
    const workId = PULL_WORK.replace(/\d+$/, String(pr));
    await on.seesPull(pr, { ...botMerge(on.at(1)), ...more });
    expect(on.issueOf(workId)).toBe(issue);
    expect(on.followups()).toEqual([]);
  }
});

test("with Linear team ONE and Jira project PROJ_ONE both present, PROJ_ONE-46 resolves only to Jira", async () => {
  await using on = await openJiraAdoption({
    withLinear: true,
    projectKey: "PROJ_ONE",
  });
  await on.look();
  on.reads.answer("JigLinearIssueNumber", ({ variables }) =>
    Number(variables.number) === 46
      ? numberedLinear("ONE", "issue-46")
      : numberedLinear("ONE"),
  );
  on.reads.answer("JigLinearIssue", () =>
    linearAnswer(
      linearIssue({
        id: "issue-46",
        identifier: "ONE-46",
        url: "https://tracker.example/issue/ONE-46",
      }),
    ),
  );
  expect(
    (
      await on.reads.refresher.refresh({
        partition: LINEAR_PARTITION,
        target: `["${TEAM}","issue-46"]`,
      })
    ).kind,
  ).toBe("refreshed");
  on.putJira(
    makeJiraIssue({
      id: "20046",
      key: "PROJ_ONE-46",
      projectKey: "PROJ_ONE",
      labels: ["jig:hold"],
    }),
  );

  await on.seesPull(7, {
    ...botMerge(on.at(1)),
    title: "Do it (PROJ_ONE-46)",
  });
  expect(on.issueOf(PULL_WORK)).toBe(
    `issue:${JIRA_INSTANCE}:${PROJECT_ID}:20046`,
  );
  expect(on.followups()).toEqual([]);
});
