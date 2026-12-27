// Scope: one repository that a Jira project serves, on recovered storage, for
// the tests of which issue a listed author's merge names. Jira is a function
// here, and a second Hub process can take over the same store.
import { expect } from "bun:test";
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
  adoptionTrackers,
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
import { PULL_WORK, REPO, show } from "../packages/hub-takeover-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";
import type { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

export const NOW_MS = 1_765_880_000_000;
export const PR_SELF_ISSUE = `issue:${FORGE}:${REPO_ID}:7`;
export const jiraIssue = (id: string) =>
  `issue:${JIRA_INSTANCE}:${PROJECT_ID}:${id}`;
export const jiraTarget = (id: string) => ({
  partition: JIRA_PARTITION,
  target: issueTarget(PROJECT_ID, id),
});

/** One issue as Jira shows it. */
export const shownIssue = (
  id: string,
  key: string,
  { held = false, projectId = PROJECT_ID } = {},
) =>
  Response.json({
    id,
    key,
    fields: {
      project: { id: projectId, key: key.replace(/-\d+$/, "") },
      summary: `Jira issue ${key}`,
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
  });

export const refusedIssue = (statusCode = 404) =>
  Response.json({ errorMessages: ["Not found"] }, { status: statusCode });

export const newClock = () => createScriptedClock({ wallMs: NOW_MS });

/** One Hub process. `jira` answers a path below the site's API, and without it
 * no Jira site is configured. */
export async function openJiraMerges(
  f: ReturnType<typeof recoveryFixture>,
  {
    clock = newClock(),
    configuredKey = "OLD",
    jira,
    isFirst = true,
  }: {
    readonly clock?: ReturnType<typeof newClock>;
    readonly configuredKey?: string;
    readonly jira?: (path: string) => Response;
    /** Whether the store is new, and not what an earlier process left. */
    readonly isFirst?: boolean;
  },
) {
  const proc = await startOutbound(f, clock);
  const { hub } = proc;
  if (isFirst)
    for (const partition of [
      REPO_PARTITION,
      `tracker:${FORGE}`,
      JIRA_PARTITION,
    ])
      expect((await hub.addPartition(partition)).ok).toBe(true);

  const reads = await openReads({
    storage: hub,
    nowMs: clock.wallMs,
    forgeId: FORGE,
    takeOverAuthors: AUTHORS,
  });
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigMergedPulls", () => pullsAnswer([]));

  const jiraRequests: string[] = [];
  const config = readSources({
    ...sourcesConfig(f.dir),
    jira: {
      ...jiraConfig(join(f.dir, "jira-token")),
      projects: {
        [PROJECT_ID]: { key: configuredKey, repositoryId: String(REPO_ID) },
      },
    },
  });
  const harness = createHarness({ capacity: 500 });
  const jiraClock = {
    ...harness.clock,
    wallMs: clock.wallMs,
    sleep: async () => "elapsed" as const,
  };
  const built = buildJiraSource({
    http: {
      clock: jiraClock,
      budget: harness.budget,
      store: harness.store,
      requestId: () => uniqueRequestId("jira-merges"),
      fetch: async (url) => {
        const { pathname } = new URL(url);
        const path = pathname.replace(/^.*\/rest\/api\/3/, "");
        jiraRequests.push(path);
        return jira?.(path) ?? refusedIssue();
      },
    },
    governed: {
      ...harness,
      clock: jiraClock,
      registry: breakerRegistry(config),
    },
    scope: { check: async () => ({ kind: "served", authorityGeneration: 1 }) },
    config,
    token: () => () => "jira-token-1",
  });
  const jiraRefresher = createSourceRefresher({
    storage: hub,
    readers: built.readers,
    nowMs: clock.wallMs,
    onDefect: () => undefined,
  });
  const { refresher } = reads;
  const source = {
    forgeId: FORGE,
    repositories: [{ ...REPOSITORY, takeOverAuthors: AUTHORS }],
    scope: reads.scope,
    refresher: {
      ...refresher,
      refresh: (...args: Parameters<typeof refresher.refresh>) =>
        args[0].partition === JIRA_PARTITION
          ? jiraRefresher.refresh(...args)
          : refresher.refresh(...args),
      refreshUnmoved: (...args: Parameters<typeof refresher.refreshUnmoved>) =>
        args[0].partition === JIRA_PARTITION
          ? jiraRefresher.refreshUnmoved(...args)
          : refresher.refreshUnmoved(...args),
    },
    reader: reads.github,
    ...(jira ? { jira: built.issues } : {}),
  };

  const told: string[] = [];
  const log = logAdoption({ log: () => undefined });
  const trackers = adoptionTrackers(source);
  const lookOnce = createAdoptions({
    ...trackers.options,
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
  const look = async () => {
    await lookOnce(never);
  };
  /** What Work and the Inbox read the repository with. */
  const repositories = trackers.repositories([
    {
      repositoryId: String(REPO_ID),
      repoId: REPO,
      workPartition: REPO_PARTITION,
      trackerWork: true,
    },
  ]);
  return {
    hub,
    clock,
    look,
    told,
    jiraRequests,
    repositories,
    readIssue: (id: string) => jiraRefresher.refresh(jiraTarget(id)),
    issue: () => hub.adoptedMergeSource(PULL_WORK)?.issue,
    followups: () => hub.followupsToOffer(FORGE, String(REPO_ID)),
    /** A listed author merges a pull request that names `key`. */
    async merges(key: string, more: Record<string, unknown> = {}) {
      await look();
      const mergedAt = Temporal.Instant.fromEpochMilliseconds(
        clock.wallMs() + 60_000,
      ).toString();
      const merged = {
        ...botMerge(mergedAt),
        title: `Do it (${key})`,
        headRefName: `fix/${key.toLowerCase()}`,
        updatedAt: mergedAt,
        ...more,
      };
      reads.answer("JigMergedPulls", () =>
        success({
          repository: {
            databaseId: REPO_ID,
            owner: { databaseId: OWNER_ID },
            pullRequests: list([{ number: 7, ...merged }]),
          },
        }),
      );
      reads.answer("JigPull", () => pullAnswer(merged));
      show(reads, { more: merged });
      await clock.advance(300_000);
      await look();
      await clock.advance(5_000);
      await look();
    },
    [Symbol.dispose]: () => proc[Symbol.dispose](),
  };
}
