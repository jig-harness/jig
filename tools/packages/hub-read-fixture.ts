// Scope: the trusted readers over a provisioned storage with a scripted
// transport, and answers in the shape each source sends. Nothing here reaches
// a network: a test says what every query answers.
import { byListedAuthor } from "../../packages/hub/src/program/adoptions.ts";
import { object } from "../../packages/hub/src/server/wire.ts";
import {
  createHarness,
  probeOk,
  probeRequest,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  runProbe,
  type SendResult,
} from "../../packages/hub/src/core/governed-call.ts";
import {
  createGithubReader,
  type HubMark,
  createInventoryScanner,
  createLinearReader,
  createSourceRefresher,
  type GovernedSource,
  type IntakeDefect,
  type RefreshStorage,
  type ScanStorage,
  type SourceAnswer,
  type SourceRequest,
} from "../../packages/hub/src/intake/index.ts";
import type {
  HubStorage,
  RecoveredHubStorage,
  SourceTarget,
} from "../../packages/hub/src/storage/index.ts";
import {
  BASE,
  FORGE,
  HEAD,
  openBindings,
  openIntakeStorage,
  OWNER_ID,
  REPO_ID,
  REPO_PARTITION,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import { CLOCK_MS, HubFixtureError } from "./hub-server-data.ts";

type Reply = SendResult<SourceAnswer>;
type Answer = (request: SourceRequest) => Reply | Promise<Reply>;

export const REPOSITORY = {
  repositoryId: String(REPO_ID),
  ownerId: String(OWNER_ID),
  owner: "Example-Owner",
  name: "Sample",
} as const;

/** A source answers only what a query asks for. The scripted answers carry the
 * repository's owner, so it is left out when the query does not name it. */
function withAskedFields(request: SourceRequest, reply: Reply): Reply {
  if (reply.kind !== "success" || request.query.includes("owner {"))
    return reply;
  const data = object(reply.value.data);
  const repository = object(data?.repository);
  if (!data || !repository) return reply;
  const { owner: _unasked, ...asked } = repository;
  return {
    ...reply,
    value: { ...reply.value, data: { ...data, repository: asked } },
  };
}

export const PULL = { partition: REPO_PARTITION, target: '["pull",7]' };

export async function openReads(
  options: {
    capacity?: number;
    forgeId?: string;
    resetAtMs?: number;
    nowMs?: () => number;
    /** The repository each Linear team's issues belong to. */
    teamRepositories?: ReadonlyMap<string, string>;
    /** The storage of a whole Hub, in place of one for the reads alone. */
    storage?: RecoveredHubStorage;
    /** The authors whose pull requests the Hub takes over. */
    takeOverAuthors?: readonly string[];
  } = {},
) {
  const opened = openIntakeStorage();
  const forgeId = options.forgeId ?? FORGE;
  const { registry, bindings, scope } = await openBindings(forgeId);
  const harness = createHarness(options);
  const governed = options.nowMs
    ? { ...harness, clock: { ...harness.clock, wallMs: options.nowMs } }
    : harness;
  const requests: SourceRequest[] = [];
  const answers = new Map<string, Answer>();
  const defects: IntakeDefect[] = [];
  const marks: HubMark[] = [];
  const source: GovernedSource = {
    governed,
    key: TRACKER,
    scope,
    requestId: () => uniqueRequestId("intake"),
    async transport(request) {
      requests.push(request);
      const answer = answers.get(request.operation);
      if (!answer) return { kind: "refused", code: "invalid-reply" };
      return withAskedFields(request, await answer(request));
    },
  };
  const { takeOverAuthors } = options;
  const isListed =
    options.storage &&
    byListedAuthor(
      {
        repositories: [
          { ...REPOSITORY, ...(takeOverAuthors ? { takeOverAuthors } : {}) },
        ],
      },
      options.storage,
    );
  const policyStorage = options.storage;
  const github = createGithubReader({
    ...source,
    forgeId,
    repositories: [
      { ...REPOSITORY, ...(takeOverAuthors ? { takeOverAuthors } : {}) },
    ],
    onHubMark: async (mark) => void marks.push(mark),
    ...(options.storage
      ? {
          tracksReadiness: (repo, number) =>
            options.storage?.tracksPullReadiness(repo, number) ?? false,
          isTakenOver: (workId) =>
            options.storage?.isTakenOver(workId) || isListed?.(workId) || false,
          onManagedBase: async (_repository, base, observedAtMs) => {
            await policyStorage?.recordRepoProviderPolicy(
              `${REPOSITORY.owner}/${REPOSITORY.name}`.toLowerCase(),
              base ? (base.allowedProviders ?? null) : "unread",
              observedAtMs,
            );
          },
        }
      : {}),
  });
  const linear = createLinearReader({
    ...source,
    organizationId: WORKSPACE,
    ...(options.teamRepositories
      ? { teamRepositories: options.teamRepositories }
      : {}),
    forge: {
      forgeId,
      webOrigin: "https://forge.example",
      repositories: [REPOSITORY],
    },
  });
  const readers = [github, linear];
  const storage: RefreshStorage & ScanStorage =
    options.storage ?? opened.storage;
  const nowMs = options.nowMs ?? (() => governed.clock.wallMs());
  const refresher = createSourceRefresher({
    storage,
    readers,
    nowMs,
    onDefect: (defect) => defects.push(defect),
  });
  return {
    ...opened,
    registry,
    bindings,
    scope,
    clock: governed.clock,
    requests,
    defects,
    marks,
    github,
    linear,
    refresher,
    scanner: createInventoryScanner({
      storage,
      readers,
      scope,
      refresher,
      nowMs,
      onDefect: (defect) => defects.push(defect),
    }),
    /** Wait out an open breaker's hold and let its recovery check pass. */
    async recover() {
      await governed.clock.advance(80_000);
      const probe = await runProbe(governed, probeRequest({ send: probeOk }));
      if (!probe.ok)
        throw new HubFixtureError(`recovery check: ${probe.failure.code}`);
    },
    /** Say what one query answers from now on. */
    answer(operation: string, answer: Answer) {
      answers.set(operation, answer);
    },
  };
}

export type Reads = Awaited<ReturnType<typeof openReads>>;

export const REFRESHED = { kind: "refreshed" } as const;

/** What is kept about the pull request most tests read. */
export const pullRow = ({ storage }: Reads) =>
  storage.sourceItem(PULL.partition, PULL.target);

let deliveries = 0;
/** What a webhook leaves behind: the target must be read again. */
export function deliver(storage: HubStorage, target: SourceTarget = PULL) {
  deliveries += 1;
  const decision = storage.recordWebhookDelivery({
    ...target,
    authenticatedIdentity: `delivery-${deliveries}`,
    bodyDigest: `sha256:${"d".repeat(64)}`,
    receivedAtMs: CLOCK_MS,
  });
  if (!decision.ok) throw new HubFixtureError(`delivery: ${decision.code}`);
}

export const success = (data: unknown, errors?: unknown): Reply => ({
  kind: "success",
  value: errors === undefined ? { data } : { data, errors },
});
export const refused = (
  code: "access-missing" | "quota-wait" | "invalid-reply",
): Reply => ({ kind: "refused", code });
export const outage: Reply = {
  kind: "remote-failure",
  cause: "unreachable",
  exhausted: true,
};

export const list = (nodes: readonly unknown[], next?: string) => ({
  nodes,
  pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null },
});

const repositoryData = (fields: object) => ({
  repository: {
    databaseId: REPO_ID,
    nameWithOwner: "Example-Owner/Sample",
    owner: { databaseId: OWNER_ID },
    ...fields,
  },
});

export const notFound = (...path: string[]) => [
  { type: "NOT_FOUND", path, message: "Could not resolve the item." },
];
export const forbidden = (...path: string[]) => [
  { type: "FORBIDDEN", path, message: "Resource not accessible." },
];

export const person = (databaseId: number, login = `person-${databaseId}`) => ({
  __typename: "User",
  login,
  databaseId,
});

export function pullData(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    title: "Add a sample",
    url: "https://forge.example/example-owner/sample/pull/7",
    state: "OPEN",
    isDraft: false,
    updatedAt: "2026-12-16T10:00:00Z",
    additions: 12,
    deletions: 3,
    changedFiles: 2,
    headRefOid: HEAD,
    baseRefOid: BASE,
    baseRefName: "main",
    mergeStateStatus: "CLEAN",
    reviewDecision: "REVIEW_REQUIRED",
    author: person(501),
    comments: { totalCount: 4 },
    labels: list([{ name: "ready" }]),
    reviewRequests: list([]),
    closingIssuesReferences: list([]),
    reviewThreads: list([{ isResolved: true }, { isResolved: false }]),
    timelineItems: list([]),
    ...overrides,
  };
}

export const pullAnswer = (
  overrides: Record<string, unknown> = {},
  errors?: unknown,
) => success(repositoryData({ pullRequest: pullData(overrides) }), errors);
export const absentPull = success(
  repositoryData({ pullRequest: null }),
  notFound("repository", "pullRequest"),
);
export const absentIssue = success(
  repositoryData({ issue: null }),
  notFound("repository", "issue"),
);
/** No pull request, and no word that it does not exist. */
export const unexplainedNull = success(repositoryData({ pullRequest: null }));
export const hiddenRepository = success(
  { repository: null },
  notFound("repository"),
);
export const forbiddenPull = success(
  repositoryData({ pullRequest: null }),
  forbidden("repository", "pullRequest"),
);
/** A page that ends the list and does not hold what is on it. */
export const pagelessPulls = success(
  repositoryData({ pullRequests: { ...list([]), nodes: null } }),
);
const listing =
  (field: "pullRequests" | "issues") =>
  (numbers: readonly number[], next?: string) =>
    success(
      repositoryData({
        [field]: list(
          numbers.map((number) => ({ number })),
          next,
        ),
      }),
    );
export const pullsAnswer = listing("pullRequests");
export const issuesAnswer = listing("issues");

/** One page of the open issues, each with its last change and its labels. */
export const openIssuesAnswer = (
  issues: Readonly<Record<string, string>>,
  next?: string,
  labels: Readonly<Record<string, readonly string[]>> = {},
  /** In place of the labels of every issue. */
  allLabels?: object,
  relationships: Readonly<Record<string, object>> = {},
) =>
  success(
    repositoryData({
      issues: list(
        Object.entries(issues).map(([number, updatedAt]) => ({
          number: Number(number),
          updatedAt,
          labels:
            allLabels ?? list((labels[number] ?? []).map((name) => ({ name }))),
          ...relationships[number],
        })),
        next,
      ),
    }),
  );

export const review = (
  id: number,
  author: number,
  state: string,
  overrides: Record<string, unknown> = {},
) => ({
  __typename: "PullRequestReview",
  id: `PRR_${id}`,
  fullDatabaseId: String(id),
  state,
  submittedAt: "2026-12-16T09:00:00Z",
  commit: { oid: HEAD },
  author: person(author),
  ...overrides,
});

export function issueData(overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: "Sample issue",
    url: "https://forge.example/example-owner/sample/issues/12",
    state: "OPEN",
    stateReason: null,
    updatedAt: "2026-12-16T10:00:00Z",
    closedAt: null,
    author: person(501),
    assignees: list([]),
    labels: list([]),
    parent: null,
    blockedBy: list([]),
    closedByPullRequestsReferences: list([]),
    ...overrides,
  };
}

export const issueAnswer = (
  overrides: Record<string, unknown> = {},
  errors?: unknown,
) => success(repositoryData({ issue: issueData(overrides) }), errors);

/** The head of the default branch, as the source names it. */
export const baseAnswer = (
  oid: string | null = BASE,
  priorityPolicy: unknown = null,
  ref?: object,
) =>
  success(
    repositoryData({
      defaultBranchRef: oid === null ? null : { name: "main", target: { oid } },
      priorityPolicy,
      ...(ref ? { ref } : {}),
    }),
  );

export const commitAnswer = (
  contexts: readonly unknown[] | null,
  next?: string,
) =>
  success(
    repositoryData({
      object: {
        __typename: "Commit",
        oid: HEAD,
        statusCheckRollup:
          contexts === null ? null : { contexts: list(contexts, next) },
      },
    }),
  );

export const checkRun = (id: number, name: string, conclusion: string) => ({
  __typename: "CheckRun",
  databaseId: id,
  name,
  status: "COMPLETED",
  conclusion,
  startedAt: "2026-12-16T09:58:00Z",
  completedAt: "2026-12-16T09:59:00Z",
  detailsUrl: "https://forge.example/checks/1",
  checkSuite: { app: { slug: "github-actions" } },
});

export function linearIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: "issue-42",
    team: { id: TEAM },
    identifier: "ENG-42",
    title: "Sample issue",
    url: "https://tracker.example/issue/ENG-42",
    priority: 2,
    trashed: null,
    updatedAt: "2026-12-16T10:00:00.000Z",
    completedAt: null,
    canceledAt: null,
    state: { name: "In Progress", type: "started" },
    creator: { id: "person-1" },
    assignee: null,
    parent: null,
    labels: list([]),
    inverseRelations: list([]),
    attachments: list([]),
    ...overrides,
  };
}

export const linearAnswer = (
  issue: object | null,
  elsewhere: object | null = issue,
) =>
  success({
    organization: { id: WORKSPACE },
    team: { id: TEAM, issues: { nodes: issue === null ? [] : [issue] } },
    issues: { nodes: elsewhere === null ? [] : [elsewhere] },
  });

export const linearListAnswer = (nodes: readonly object[], next?: string) =>
  success({
    organization: { id: WORKSPACE },
    team: { id: TEAM, issues: list(nodes, next) },
  });
