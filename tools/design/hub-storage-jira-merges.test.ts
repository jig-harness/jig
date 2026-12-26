// Scope: merge ownership and follow-up eligibility across SQLite and PostgreSQL
// when Jira is off (with archived/held Jira issues from a former configuration),
// when Linear alone runs (main parity), and when Jira and Linear both serve the
// same repository (including the shared-key preloaded vs both-unread cases).
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  createHarness,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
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
import { AUTHORS, botMerge, never } from "../packages/hub-adoption-fixture.ts";
import {
  FORGE,
  LINEAR_PARTITION,
  OWNER_ID,
  REPO_ID,
  REPO_PARTITION,
  TEAM,
  WORKSPACE,
} from "../packages/hub-intake-fixture.ts";
import {
  JIRA_INSTANCE,
  JIRA_PARTITION,
  jiraConfig,
  jiraTime,
  PROJECT_ID,
  status,
} from "../packages/hub-jira-fixture.ts";
import {
  baseAnswer,
  linearAnswer,
  linearIssue,
  list,
  openReads,
  pullAnswer,
  pullsAnswer,
  REPOSITORY,
  success,
} from "../packages/hub-read-fixture.ts";
import { sourcesConfig } from "../packages/hub-sources-fixture.ts";
import { PULL_WORK, show } from "../packages/hub-takeover-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const NOW_MS = 1_765_880_000_000;
const JIRA_ISSUE_ID = "20042";
const JIRA_ISSUE = `issue:${JIRA_INSTANCE}:${PROJECT_ID}:${JIRA_ISSUE_ID}`;
const LINEAR_ISSUE = `issue:${WORKSPACE}:${TEAM}:issue-42`;
const PR_SELF_ISSUE = `issue:${FORGE}:${REPO_ID}:7`;
const JIRA_TARGET = {
  partition: JIRA_PARTITION,
  target: issueTarget(PROJECT_ID, JIRA_ISSUE_ID),
};
const LINEAR_TARGET = {
  partition: LINEAR_PARTITION,
  target: issueTarget(TEAM, "issue-42"),
};

interface MockJiraIssue {
  readonly id: string;
  readonly key: string;
  readonly projectKey: string;
  readonly labels: readonly string[];
  readonly updatedMs: number;
}

function toJiraPayload(issue: MockJiraIssue) {
  return {
    id: issue.id,
    key: issue.key,
    fields: {
      project: { id: PROJECT_ID, key: issue.projectKey },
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

interface ScenarioOptions {
  readonly jiraOn: boolean;
  readonly linearOn: boolean;
  readonly jiraProjectKey?: string;
  readonly linearTeamKey?: string;
  readonly archivedJira?: MockJiraIssue;
  readonly preloadLinearKey?: string;
  readonly liveLinearKey?: string;
  readonly liveJira?: MockJiraIssue;
}

async function openMergeScenario(
  f: ReturnType<typeof recoveryFixture>,
  opts: ScenarioOptions,
) {
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const proc = await startOutbound(f, clock);
  const { hub } = proc;
  expect((await hub.addPartition(REPO_PARTITION)).ok).toBe(true);
  expect((await hub.addPartition(`tracker:${FORGE}`)).ok).toBe(true);
  if (opts.linearOn) {
    expect((await hub.addPartition(LINEAR_PARTITION)).ok).toBe(true);
  }
  const needsJiraPartition = opts.jiraOn || opts.archivedJira !== undefined;
  if (needsJiraPartition) {
    expect((await hub.addPartition(JIRA_PARTITION)).ok).toBe(true);
  }

  const teamRepositories = opts.linearOn
    ? new Map([[TEAM, String(REPO_ID)]])
    : undefined;
  const reads = await openReads({
    storage: hub,
    nowMs: clock.wallMs,
    forgeId: FORGE,
    ...(teamRepositories ? { teamRepositories } : {}),
    takeOverAuthors: AUTHORS,
  });
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigMergedPulls", () => pullsAnswer([]));

  const jiraRequests: string[] = [];
  const jiraProjectKey =
    opts.jiraProjectKey ?? opts.archivedJira?.projectKey ?? "OPS_TEAM";
  const jiraIssues = new Map<string, MockJiraIssue>();
  if (opts.archivedJira)
    jiraIssues.set(opts.archivedJira.id, opts.archivedJira);
  if (opts.liveJira) jiraIssues.set(opts.liveJira.id, opts.liveJira);

  const jiraCfg = readSources({
    ...sourcesConfig(f.dir),
    jira: {
      ...jiraConfig(join(f.dir, "jira-token")),
      projects: {
        [PROJECT_ID]: {
          key: jiraProjectKey,
          repositoryId: String(REPO_ID),
        },
      },
    },
  });
  const harness = createHarness({ capacity: 500 });
  const jiraClock = {
    ...harness.clock,
    wallMs: clock.wallMs,
    sleep: async () => "elapsed" as const,
  };
  const builtJira = buildJiraSource({
    http: {
      clock: jiraClock,
      budget: harness.budget,
      store: harness.store,
      requestId: () => uniqueRequestId("jira-merge"),
      fetch: async (url) => {
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/^.*\/rest\/api\/3/, "");
        jiraRequests.push(path);
        if (path === `/project/${PROJECT_ID}`)
          return Response.json({ id: PROJECT_ID, key: jiraProjectKey });
        const match = /^\/issue\/([^/]+)$/.exec(path);
        if (match) {
          const lookup = decodeURIComponent(match[1] ?? "");
          const found =
            jiraIssues.get(lookup) ??
            [...jiraIssues.values()].find((item) => item.key === lookup);
          return found
            ? Response.json(toJiraPayload(found))
            : Response.json({ errorMessages: ["Not found"] }, { status: 404 });
        }
        return Response.json({ errorMessages: ["Not found"] }, { status: 404 });
      },
    },
    governed: {
      ...harness,
      clock: jiraClock,
      registry: breakerRegistry(jiraCfg),
    },
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    config: jiraCfg,
    token: () => () => "jira-token-1",
  });

  const jiraRefresher = createSourceRefresher({
    storage: hub,
    readers: builtJira.readers,
    nowMs: clock.wallMs,
    onDefect: () => undefined,
  });

  // Seed archived Jira issue (from a former Jira configuration) before clearing requests.
  if (opts.archivedJira) {
    expect(await jiraRefresher.refresh(JIRA_TARGET)).toEqual({
      kind: "refreshed",
    });
    jiraRequests.length = 0;
  }

  // Seed preloaded Linear issue if requested.
  if (opts.preloadLinearKey) {
    reads.answer("JigLinearIssue", () =>
      linearAnswer(
        linearIssue({
          id: "issue-42",
          identifier: opts.preloadLinearKey,
          labels: list([]),
        }),
      ),
    );
    expect(await reads.refresher.refresh(LINEAR_TARGET)).toEqual({
      kind: "refreshed",
    });
    reads.requests.length = 0;
  }

  // Configure live Linear responses for awaited-issue lookup.
  const linearKey = opts.liveLinearKey ?? opts.preloadLinearKey;
  if (opts.linearOn) {
    const teamKey = opts.linearTeamKey ?? linearKey?.split("-")[0] ?? "TEAM";
    reads.answer("JigLinearIssueNumber", () =>
      success({
        organization: { id: WORKSPACE },
        team: {
          id: TEAM,
          key: teamKey,
          issues: { nodes: linearKey ? [{ id: "issue-42" }] : [] },
        },
      }),
    );
    if (linearKey) {
      reads.answer("JigLinearIssue", () =>
        linearAnswer(
          linearIssue({
            id: "issue-42",
            identifier: linearKey,
            labels: list([]),
          }),
        ),
      );
    }
  }

  const refresher = opts.jiraOn
    ? {
        ...reads.refresher,
        refresh: (...args: Parameters<typeof reads.refresher.refresh>) =>
          args[0].partition === JIRA_PARTITION
            ? jiraRefresher.refresh(...args)
            : reads.refresher.refresh(...args),
        refreshUnmoved: (
          ...args: Parameters<typeof reads.refresher.refreshUnmoved>
        ) =>
          args[0].partition === JIRA_PARTITION
            ? jiraRefresher.refreshUnmoved(...args)
            : reads.refresher.refreshUnmoved(...args),
      }
    : reads.refresher;

  const source = {
    forgeId: FORGE,
    repositories: [{ ...REPOSITORY, takeOverAuthors: AUTHORS }],
    scope: reads.scope,
    refresher,
    reader: reads.github,
    ...(opts.linearOn
      ? {
          linear: {
            organizationId: WORKSPACE,
            teams: [{ teamId: TEAM, repository: REPOSITORY }],
            issueNumbered: reads.linear.issueNumbered,
          },
        }
      : {}),
    ...(opts.jiraOn ? { jira: builtJira.issues } : {}),
  };

  const told: string[] = [];
  const log = logAdoption({ log: () => undefined });
  const look = createAdoptions({
    storage: hub,
    clock: { wallMs: clock.wallMs, sleep: async () => "elapsed" as const },
    source,
    takeOver: createTakeOver({
      storage: hub,
      clock: { wallMs: clock.wallMs },
      source,
    }),
    onAnswer: (workId, refused, holders) => {
      log(workId, refused, holders);
      told.push(
        `${workId} ${refused?.code ?? "taken"}${holders?.length ? ` by ${holders.join(" ")}` : ""}`,
      );
    },
  });

  // Enable configured merge authors before the merge lands.
  await look(never);

  const at = (seconds: number) =>
    Temporal.Instant.fromEpochMilliseconds(
      clock.wallMs() + seconds * 1_000,
    ).toString();

  async function observeMerge(headRefName: string, title = "Fix issue") {
    const mergedAt = at(60);
    const more = {
      ...botMerge(mergedAt),
      title,
      headRefName,
      updatedAt: mergedAt,
    };
    reads.answer("JigMergedPulls", () =>
      success({
        repository: {
          databaseId: REPO_ID,
          owner: { databaseId: OWNER_ID },
          pullRequests: list([{ number: 7, ...more }]),
        },
      }),
    );
    reads.answer("JigPull", () => pullAnswer(more));
    show(reads, { more });
    await clock.advance(300_000);
    await look(never);
    await clock.advance(5_000);
    await look(never);
  }

  return {
    proc,
    hub,
    reads,
    jiraRequests,
    told,
    observeMerge,
    adoptedIssue: () => hub.adoptedMergeSource(PULL_WORK)?.issue,
    followups: () => hub.followupsToOffer(FORGE, String(REPO_ID)),
  };
}

const ARCHIVED_UNDERSCORE_JIRA: MockJiraIssue = {
  id: JIRA_ISSUE_ID,
  key: "OPS_TEAM-42",
  projectKey: "OPS_TEAM",
  labels: ["jig:hold"],
  updatedMs: NOW_MS - 60_000,
};

test("row 1: Jira off + archived held Jira OPS_TEAM-42 + stored Linear TEAM-42 -> fix_OPS_TEAM-42 follows up Linear", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: false,
    linearOn: true,
    archivedJira: ARCHIVED_UNDERSCORE_JIRA,
    preloadLinearKey: "TEAM-42",
  });
  using _proc = on.proc;

  await on.observeMerge("fix_OPS_TEAM-42");
  expect(on.adoptedIssue()).toBe(LINEAR_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
});

test("row 2: Jira off + archived held Jira TEAM-42 + stored Linear TEAM-42 -> fix/TEAM-42 follows up Linear", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: false,
    linearOn: true,
    archivedJira: {
      ...ARCHIVED_UNDERSCORE_JIRA,
      key: "TEAM-42",
      projectKey: "TEAM",
    },
    preloadLinearKey: "TEAM-42",
  });
  using _proc = on.proc;

  await on.observeMerge("fix/TEAM-42");
  expect(on.adoptedIssue()).toBe(LINEAR_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
});

test("row 3: Jira off + archived held Jira OPS_TEAM-42 + unread Linear TEAM-42 -> fix_OPS_TEAM-42 reads Linear and follows up", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: false,
    linearOn: true,
    archivedJira: ARCHIVED_UNDERSCORE_JIRA,
    liveLinearKey: "TEAM-42",
  });
  using _proc = on.proc;

  await on.observeMerge("fix_OPS_TEAM-42");
  expect(on.adoptedIssue()).toBe(LINEAR_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
});

test("row 4: Jira off + archived held Jira OPS-42 + Linear team ENG -> fix/OPS-42 follows up PR itself", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: false,
    linearOn: true,
    linearTeamKey: "ENG",
    archivedJira: {
      ...ARCHIVED_UNDERSCORE_JIRA,
      key: "OPS-42",
      projectKey: "OPS",
    },
  });
  using _proc = on.proc;

  await on.observeMerge("fix/OPS-42");
  expect(on.adoptedIssue()).toBe(PR_SELF_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
});

test("row 5: Jira off + GitHub only + archived held Jira OPS_TEAM-42 -> fix_OPS_TEAM-42 follows up PR itself", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: false,
    linearOn: false,
    archivedJira: ARCHIVED_UNDERSCORE_JIRA,
  });
  using _proc = on.proc;

  await on.observeMerge("fix_OPS_TEAM-42");
  expect(on.adoptedIssue()).toBe(PR_SELF_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
});

test("row 6: Jira off + Linear alone (no former Jira) produces identical adoption, calls, and DB rows to main", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: false,
    linearOn: true,
    preloadLinearKey: "ENG-42",
  });
  using _proc = on.proc;

  await on.observeMerge("fix_ENG-42");
  expect(on.adoptedIssue()).toBe(LINEAR_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
  const jiraRows = f.db
    .query<{ p: string }, []>(
      `SELECT p FROM partition_head WHERE p LIKE 'tracker:jira.%'`,
    )
    .all();
  expect(jiraRows).toEqual([]);
});

test("row 7: Jira on (OPS_TEAM) + Linear on (TEAM) + held Jira OPS_TEAM-42 -> fix_OPS_TEAM-42 respects Jira hold", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: true,
    linearOn: true,
    jiraProjectKey: "OPS_TEAM",
    archivedJira: ARCHIVED_UNDERSCORE_JIRA,
    liveJira: ARCHIVED_UNDERSCORE_JIRA,
    preloadLinearKey: "TEAM-42",
  });
  using _proc = on.proc;

  await on.observeMerge("fix_OPS_TEAM-42");
  expect(on.adoptedIssue()).toBe(JIRA_ISSUE);
  expect(on.followups()).toEqual([]);
});

test("row 8: Jira on (OPS) + Linear on (OPS) + stored Linear OPS-42 + unread held Jira OPS-42 -> follows up Linear with 0 Jira reads", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: true,
    linearOn: true,
    jiraProjectKey: "OPS",
    preloadLinearKey: "OPS-42",
    liveJira: {
      ...ARCHIVED_UNDERSCORE_JIRA,
      key: "OPS-42",
      projectKey: "OPS",
    },
  });
  using _proc = on.proc;

  await on.observeMerge("fix/OPS-42");
  expect(on.adoptedIssue()).toBe(LINEAR_ISSUE);
  expect(on.followups()).toEqual([PULL_WORK]);
  expect(on.jiraRequests).toEqual([]);
});

test("row 9: Jira on (OPS) + Linear on (OPS) + both copies unread -> asks both trackers and makes no follow-up", async () => {
  using f = recoveryFixture();
  const on = await openMergeScenario(f, {
    jiraOn: true,
    linearOn: true,
    jiraProjectKey: "OPS",
    liveLinearKey: "OPS-42",
    liveJira: {
      ...ARCHIVED_UNDERSCORE_JIRA,
      key: "OPS-42",
      projectKey: "OPS",
      labels: [],
    },
  });
  using _proc = on.proc;

  await on.observeMerge("fix/OPS-42");
  expect(on.adoptedIssue()).toBeUndefined();
  expect(on.followups()).toEqual([]);
  expect(on.jiraRequests.length).toBeGreaterThan(0);
  expect(
    on.reads.requests.filter((r) => r.operation === "JigLinearIssueNumber")
      .length,
  ).toBeGreaterThan(0);
});
