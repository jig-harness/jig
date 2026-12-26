// Scope: every renamed Jira project key case across SQLite and PostgreSQL —
// (project renamed before or after issue creation x alias works or not x
// configured key OLD or NEW x issue unheld, held, or never seen/absent) x
// (merge names OLD-42 or NEW-42), plus preloaded NEW-42 with OLD-42 merges.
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
  OWNER_ID,
  REPO_ID,
  REPO_PARTITION,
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
const PR_SELF_ISSUE = `issue:${FORGE}:${REPO_ID}:7`;
const JIRA_TARGET = {
  partition: JIRA_PARTITION,
  target: issueTarget(PROJECT_ID, JIRA_ISSUE_ID),
};

interface RenameRow {
  readonly id: string;
  readonly renamed: "before" | "after";
  readonly aliasWorks: boolean;
  readonly configuredKey: "OLD" | "NEW";
  readonly issueState: "unheld" | "held" | "absent";
  readonly mergeKey: "OLD-42" | "NEW-42";
  readonly preloadJira?: boolean;
  readonly expectFollowup: boolean;
  readonly expectedIssue: string | undefined;
  readonly expectUnread: boolean;
  readonly expectedRequests: readonly string[];
}

function jiraPayload(held: boolean) {
  return {
    id: JIRA_ISSUE_ID,
    key: "NEW-42",
    fields: {
      project: { id: PROJECT_ID, key: "NEW" },
      summary: "Renamed Jira issue NEW-42",
      status: status("new"),
      resolution: null,
      resolutiondate: null,
      statuscategorychangedate: null,
      issuetype: { id: "10002", name: "Task", subtask: false },
      priority: { id: "3", name: "Medium" },
      labels: held ? ["jig:hold"] : [],
      assignee: null,
      issuelinks: [],
      updated: jiraTime(NOW_MS - 60_000),
    },
  };
}

async function runRenameRow(row: RenameRow) {
  using f = recoveryFixture();
  const clock = createScriptedClock({ wallMs: NOW_MS });
  const proc = await startOutbound(f, clock);
  using _proc = proc;
  const { hub } = proc;
  expect((await hub.addPartition(REPO_PARTITION)).ok).toBe(true);
  expect((await hub.addPartition(`tracker:${FORGE}`)).ok).toBe(true);
  expect((await hub.addPartition(JIRA_PARTITION)).ok).toBe(true);

  const reads = await openReads({
    storage: hub,
    nowMs: clock.wallMs,
    forgeId: FORGE,
    takeOverAuthors: AUTHORS,
  });
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigMergedPulls", () => pullsAnswer([]));

  const jiraRequests: string[] = [];
  const jiraCfg = readSources({
    ...sourcesConfig(f.dir),
    jira: {
      ...jiraConfig(join(f.dir, "jira-token")),
      projects: {
        [PROJECT_ID]: {
          key: row.configuredKey,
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
      requestId: () => uniqueRequestId("jira-rename"),
      fetch: async (url) => {
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/^.*\/rest\/api\/3/, "");
        jiraRequests.push(path);
        if (path === `/project/${PROJECT_ID}`)
          return Response.json({ id: PROJECT_ID, key: "NEW" });
        const match = /^\/issue\/([^/]+)$/.exec(path);
        if (match) {
          const lookup = decodeURIComponent(match[1] ?? "");
          const exists = row.issueState !== "absent";
          const matches =
            exists &&
            (lookup === JIRA_ISSUE_ID ||
              lookup === "NEW-42" ||
              (row.aliasWorks && lookup === "OLD-42"));
          return matches
            ? Response.json(jiraPayload(row.issueState === "held"))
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

  if (row.preloadJira) {
    expect(await jiraRefresher.refresh(JIRA_TARGET)).toEqual({
      kind: "refreshed",
    });
    jiraRequests.length = 0;
  }

  const refresher = {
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
  };

  const source = {
    forgeId: FORGE,
    repositories: [{ ...REPOSITORY, takeOverAuthors: AUTHORS }],
    scope: reads.scope,
    refresher,
    reader: reads.github,
    jira: builtJira.issues,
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
      told.push(`${workId} ${refused?.code ?? "taken"}`);
    },
  });

  await look(never);

  const mergedAt = Temporal.Instant.fromEpochMilliseconds(
    clock.wallMs() + 60_000,
  ).toString();
  const more = {
    ...botMerge(mergedAt),
    title: `Do it (${row.mergeKey})`,
    headRefName: `fix/${row.mergeKey.toLowerCase()}`,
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

  expect(hub.adoptedMergeSource(PULL_WORK)?.issue).toBe(row.expectedIssue);
  expect(hub.followupsToOffer(FORGE, String(REPO_ID))).toEqual(
    row.expectFollowup ? [PULL_WORK] : [],
  );
  if (row.expectUnread) {
    expect(told).toEqual([`${PULL_WORK} issue-unread`]);
  } else {
    expect(told).toEqual([`${PULL_WORK} taken`]);
  }
  expect(jiraRequests).toEqual([...row.expectedRequests]);

  // After advancing 30 minutes of retries, settled merges send 0 more Jira calls.
  const afterFirst = jiraRequests.length;
  for (let step = 0; step < 3; step += 1) {
    await clock.advance(600_000);
    await look(never);
  }
  if (!row.expectUnread) {
    expect(jiraRequests.length).toBe(afterFirst);
  } else {
    expect(hub.adoptedMergeSource(PULL_WORK)?.issue).toBeUndefined();
    expect(hub.followupsToOffer(FORGE, String(REPO_ID))).toEqual([]);
  }
}

const DIRECT_FOUND = (key: string) => [
  `/issue/${key}`,
  `/issue/${JIRA_ISSUE_ID}`,
  `/issue/${JIRA_ISSUE_ID}`,
];
const FALLBACK_FOUND = [
  "/issue/OLD-42",
  `/project/${PROJECT_ID}`,
  "/issue/NEW-42",
  `/issue/${JIRA_ISSUE_ID}`,
  `/issue/${JIRA_ISSUE_ID}`,
];
const MISS_NO_FALLBACK = (key: string) => [
  `/issue/${key}`,
  `/project/${PROJECT_ID}`,
];
const MISS_WITH_FALLBACK = [
  "/issue/OLD-42",
  `/project/${PROJECT_ID}`,
  "/issue/NEW-42",
];

const RENAME_ROWS: readonly RenameRow[] = [
  // Project renamed BEFORE issue was made (no OLD-42 alias exists)
  {
    id: "R1",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R2",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R3",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "absent",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS_NO_FALLBACK("NEW-42"),
  },
  {
    id: "R4",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: FALLBACK_FOUND,
  },
  {
    id: "R5",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: FALLBACK_FOUND,
  },
  {
    id: "R6",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "absent",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS_WITH_FALLBACK,
  },
  {
    id: "R7",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R8",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R9",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "absent",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: undefined,
    expectUnread: true,
    expectedRequests: MISS_NO_FALLBACK("NEW-42"),
  },
  {
    id: "R10",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: PR_SELF_ISSUE,
    expectUnread: false,
    expectedRequests: MISS_NO_FALLBACK("OLD-42"),
  },
  {
    id: "R11",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: PR_SELF_ISSUE,
    expectUnread: false,
    expectedRequests: MISS_NO_FALLBACK("OLD-42"),
  },
  {
    id: "R12",
    renamed: "before",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "absent",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: PR_SELF_ISSUE,
    expectUnread: false,
    expectedRequests: MISS_NO_FALLBACK("OLD-42"),
  },

  // Project renamed AFTER issue was made, alias WORKS (OLD-42 -> NEW-42)
  {
    id: "R13",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R14",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R15",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R16",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R17",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R18",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R19",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R20",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },

  // Project renamed AFTER issue was made, alias BROKEN (OLD-42 -> 404)
  {
    id: "R21",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: FALLBACK_FOUND,
  },
  {
    id: "R22",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: FALLBACK_FOUND,
  },
  {
    id: "R23",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R24",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R25",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: PR_SELF_ISSUE,
    expectUnread: false,
    expectedRequests: MISS_NO_FALLBACK("OLD-42"),
  },
  {
    id: "R26",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "OLD-42",
    expectFollowup: true,
    expectedIssue: PR_SELF_ISSUE,
    expectUnread: false,
    expectedRequests: MISS_NO_FALLBACK("OLD-42"),
  },
  {
    id: "R27",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "unheld",
    mergeKey: "NEW-42",
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },
  {
    id: "R28",
    renamed: "after",
    aliasWorks: false,
    configuredKey: "NEW",
    issueState: "held",
    mergeKey: "NEW-42",
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("NEW-42"),
  },

  // Preloaded NEW-42 already in storage, merge names OLD-42 (working alias)
  {
    id: "R29",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "unheld",
    mergeKey: "OLD-42",
    preloadJira: true,
    expectFollowup: true,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
  {
    id: "R30",
    renamed: "after",
    aliasWorks: true,
    configuredKey: "OLD",
    issueState: "held",
    mergeKey: "OLD-42",
    preloadJira: true,
    expectFollowup: false,
    expectedIssue: JIRA_ISSUE,
    expectUnread: false,
    expectedRequests: DIRECT_FOUND("OLD-42"),
  },
];

for (const row of RENAME_ROWS) {
  test(`${row.id}: renamed ${row.renamed} issue, alias ${row.aliasWorks ? "works" : "off"}, config ${row.configuredKey}, issue ${row.issueState}${row.preloadJira ? " (preloaded)" : ""}, merge ${row.mergeKey}`, async () => {
    await runRenameRow(row);
  });
}
