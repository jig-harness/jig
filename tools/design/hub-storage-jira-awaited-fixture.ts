// Scope: a Hub whose listed authors merge pull requests that name Jira issues,
// against a scripted Jira site, for every storage test of the waiting merges.
import { expect } from "bun:test";
import { join } from "node:path";
import { awaitedIssueText } from "../../packages/hub/src/adapters/viewer/attempt-facts.ts";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import { repositoryScope } from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import {
  createHarness,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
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
  list,
  openReads,
  outage,
  pullAnswer,
  pullsAnswer,
  REPOSITORY,
  success,
} from "../packages/hub-read-fixture.ts";
import { HubFixtureError } from "../packages/hub-server-data.ts";
import { sourcesConfig } from "../packages/hub-sources-fixture.ts";
import { REPO, show } from "../packages/hub-takeover-fixture.ts";
import { startOutbound } from "./hub-storage-outbound-fixture.ts";
import type { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

export const NOW_MS = 1_765_880_000_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const PR_SELF = `issue:${FORGE}:${REPO_ID}:7`;
export const jiraWork = (id: string, projectId = PROJECT_ID) =>
  `issue:${JIRA_INSTANCE}:${projectId}:${id}`;
export const jiraTarget = (id: string, projectId = PROJECT_ID) => ({
  partition: JIRA_PARTITION,
  target: issueTarget(projectId, id),
});
export const LINEAR_WORK = `issue:${WORKSPACE}:${TEAM}:issue-42`;
const LINEAR_TARGET = {
  partition: LINEAR_PARTITION,
  target: issueTarget(TEAM, "issue-42"),
};

export const projectRes = (key: string, id = PROJECT_ID) =>
  Response.json({ id, key });
export const refused = (statusCode = 404, headers?: Record<string, string>) =>
  Response.json(
    { errorMessages: [`status ${statusCode}`] },
    { status: statusCode, ...(headers ? { headers } : {}) },
  );

const EMPTY_FIELDS = {
  status: status("new"),
  resolution: null,
  resolutiondate: null,
  statuscategorychangedate: null,
  issuetype: { id: "10002", name: "Task", subtask: false },
  priority: { id: "3", name: "Medium" },
  assignee: null,
  issuelinks: [],
  updated: jiraTime(NOW_MS - 60_000),
};
export const shownIssue = (
  id: string,
  key: string,
  { held = false, projectId = PROJECT_ID } = {},
) =>
  Response.json({
    id,
    key,
    fields: {
      ...EMPTY_FIELDS,
      project: { id: projectId, key: key.replace(/-\d+$/, "") },
      summary: `Jira issue ${key}`,
      labels: held ? ["jig:hold"] : [],
    },
  });

export const linearNumbered = (key: string, ...ids: readonly string[]) =>
  success({
    organization: { id: WORKSPACE },
    team: { id: TEAM, key, issues: { nodes: ids.map((id) => ({ id })) } },
  });

type JiraHandler = (path: string) => Response | Promise<Response>;

interface OpenOptions {
  readonly clock?: ReturnType<typeof createScriptedClock>;
  readonly configuredKey?: string;
  readonly extraProjects?: Readonly<
    Record<string, { readonly key: string; readonly repositoryId: string }>
  >;
  readonly jira?: JiraHandler | undefined;
  readonly linear?: boolean;
  readonly isFirst?: boolean;
}

export async function openMerges(
  f: ReturnType<typeof recoveryFixture>,
  {
    clock = createScriptedClock({ wallMs: NOW_MS }),
    configuredKey = "PROJ",
    extraProjects = {},
    jira,
    linear = false,
    isFirst = true,
  }: OpenOptions = {},
) {
  const proc = await startOutbound(f, clock);
  const { hub } = proc;
  let reads: Awaited<ReturnType<typeof openReads>>;
  try {
    if (isFirst)
      for (const partition of [
        REPO_PARTITION,
        `tracker:${FORGE}`,
        ...(jira ? [JIRA_PARTITION] : []),
        ...(linear ? [LINEAR_PARTITION] : []),
      ])
        expect((await hub.addPartition(partition)).ok).toBe(true);
    reads = await openReads({
      storage: hub,
      nowMs: clock.wallMs,
      forgeId: FORGE,
      takeOverAuthors: AUTHORS,
      teamRepositories: new Map([[TEAM, String(REPO_ID)]]),
    });
    // `openReads` provisions an unused intake database even when `storage` is
    // supplied; close it immediately so it holds no PostgreSQL sessions.
    reads[Symbol.dispose]();
  } catch (error) {
    proc[Symbol.dispose]();
    throw error;
  }
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigMergedPulls", () => pullsAnswer([]));
  const jiraRequests: string[] = [];
  const baseSources = sourcesConfig(f.dir);
  const extraRepos = Object.values(extraProjects ?? {})
    .map(({ repositoryId }) => repositoryId)
    .filter((id) => id !== String(REPO_ID))
    .map((id) => ({
      ...baseSources.github.repositories[0],
      name: `other-${id}`,
      repositoryId: id,
    }));
  const config = readSources({
    ...baseSources,
    github: {
      ...baseSources.github,
      repositories: [...baseSources.github.repositories, ...extraRepos],
    },
    jira: {
      ...jiraConfig(join(f.dir, "jira-token")),
      projects: {
        [PROJECT_ID]: { key: configuredKey, repositoryId: String(REPO_ID) },
        ...extraProjects,
      },
    },
  });
  const harness = createHarness({ capacity: 1_000 });
  const jiraClock = {
    ...harness.clock,
    wallMs: clock.wallMs,
    monoMs: clock.monotonicMs,
    sleep: async () => "elapsed" as const,
  };
  let jiraHandler: JiraHandler | undefined = jira;
  const built = buildJiraSource({
    http: {
      clock: jiraClock,
      budget: harness.budget,
      store: harness.store,
      requestId: () => uniqueRequestId("jira-awaited"),
      fetch: async (url) => {
        const path = new URL(url).pathname.replace(/^.*\/rest\/api\/3/, "");
        jiraRequests.push(path);
        return (await jiraHandler?.(path)) ?? refused(404);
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
    ...(linear
      ? {
          linear: {
            organizationId: WORKSPACE,
            teams: [{ teamId: TEAM, repository: REPOSITORY }],
            issueNumbered: reads.linear.issueNumbered,
          },
        }
      : {}),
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
    onAnswer: (workId, ref, holders) => {
      log(workId, ref, holders);
      told.push(`${workId} ${ref?.code ?? "taken"}`);
    },
  });
  const look = async () => {
    await lookOnce(never);
  };
  let hadOutage = false;
  /** GitHub lists the merge like this; its single read says so too, or fails. */
  const listPull = (merged: Record<string, unknown>, isReadable = true) => {
    reads.answer("JigMergedPulls", () =>
      success({
        repository: {
          databaseId: REPO_ID,
          owner: { databaseId: OWNER_ID },
          pullRequests: list([merged]),
        },
      }),
    );
    show(reads, { more: merged });
    reads.answer("JigPull", () => (isReadable ? pullAnswer(merged) : outage));
  };
  const repositories = trackers.repositories([
    {
      repositoryId: String(REPO_ID),
      repoId: REPO,
      workPartition: REPO_PARTITION,
      trackerWork: true,
    },
  ]);
  const access = {
    repositories: [REPO],
    capabilities: ["work.read"],
    visibleHostIds: [],
    fleetScope: "none",
  } as unknown as ViewerAccess;
  return {
    hub,
    clock,
    reads,
    look,
    told,
    jiraRequests,
    repositories,
    setJira(next: JiraHandler) {
      jiraHandler = next;
    },
    readJira: (id: string, projectId = PROJECT_ID) =>
      jiraRefresher.refresh(jiraTarget(id, projectId)),
    readLinear: () => reads.refresher.refresh(LINEAR_TARGET),
    issue: (number = 7) =>
      hub.adoptedMergeSource(`pull:${FORGE}:${REPO_ID}:${number}`)?.issue,
    followups: () => hub.followupsToOffer(FORGE, String(REPO_ID)),
    shown(number = 7) {
      const workId = `pull:${FORGE}:${REPO_ID}:${number}`;
      const scope = repositoryScope(repositories);
      const work = hub.workItem(workId, scope);
      if (!work) throw new HubFixtureError(`${workId} not in Work`);
      return {
        text: awaitedIssueText(work).join(" "),
        cards: createInboxItems({ storage: hub, repositories })
          .items(access, scope, clock.wallMs())
          .items.map(({ summary }) => summary),
      };
    },
    async mergePull(
      {
        title,
        headRefName,
        number = 7,
      }: {
        readonly title: string;
        readonly headRefName: string;
        readonly number?: number;
      },
      extra: Record<string, unknown> = {},
    ) {
      await look();
      const mergedAt = Temporal.Instant.fromEpochMilliseconds(
        clock.wallMs() + 60_000,
      ).toString();
      const merged = {
        ...botMerge(mergedAt),
        number,
        title,
        headRefName,
        updatedAt: mergedAt,
        ...extra,
      };
      listPull(merged);
      await clock.advance(300_000);
      await look();
      await clock.advance(5_000);
      await look();
      return merged;
    },
    /** The merge changes at GitHub, and the Hub looks at it twice. */
    async changePull(merged: Record<string, unknown>, isReadable: boolean) {
      const updatedAt = Temporal.Instant.fromEpochMilliseconds(
        clock.wallMs(),
      ).toString();
      if (isReadable && hadOutage) await reads.recover();
      hadOutage = !isReadable;
      listPull({ ...merged, updatedAt }, isReadable);
      for (const waitMs of [300_000, 5_000]) {
        await clock.advance(waitMs);
        await look();
      }
    },
    [Symbol.dispose]: () => proc[Symbol.dispose](),
  };
}
