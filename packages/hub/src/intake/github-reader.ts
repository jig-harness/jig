// Scope: the trusted GitHub reader (OP-SRC-03): pull requests, issues and the
// checks of a commit, each bound to the repository's stable ID.
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import {
  type ChangedFiles,
  changedFiles,
  COMPARE_OPERATION,
  comparisonTree,
  exceptionCandidates,
  isTruncatedTree,
  regularPaths,
  rememberComparison,
  TREE_OPERATION,
} from "./github-changed-files.ts";
import { listItems } from "./github-inventory.ts";
import {
  areasUnread,
  type CatalogCache,
  readChangeAreas,
} from "./github-change-areas.ts";
import { readReleaseInventory } from "./github-releases.ts";
import { readRepositoryMergeability } from "./github-base-mergeability.ts";
import { ok } from "../core/outcome.ts";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
import {
  BATCH_RETRY,
  PULL_BATCH_SIZE,
  pullBatchQuery,
  pullPage,
  pullQueryFailure,
} from "./github-pull-batch.ts";
import { object } from "../server/wire.ts";
import { repoPartition, trackerPartition } from "../storage/records.ts";
import {
  checksOf,
  commitFacts,
  type GithubContext,
  issueFacts,
} from "./github-facts.ts";
import {
  createHoldLabelCache,
  issuePolicyRef,
  readBase,
  visibleRepository,
} from "./github-base.ts";
import {
  createPrioritiesCache,
  type KeepPriorities,
} from "./github-priorities-record.ts";
import {
  issueTypeName,
  readEpicChildFacts,
  readGithubEpicWork,
} from "./github-epic-work.ts";
import { withSummaryFindings } from "./github-review-findings.ts";
import { authorOf, readEarlierLine } from "./github-earlier-line.ts";
import { configuredMerge, listMergedPulls } from "./github-merged-pulls.ts";
import { listOpenIssues } from "./github-open-issues.ts";
import { hubMarkOf } from "./github-hub-mark.ts";
import { readRepositoryIcon } from "./github-repo-icon.ts";
import {
  FOLLOWUP_THREADS_QUERY,
  followupThreadsOf,
} from "./github-followup-threads.ts";
import {
  COMMIT_QUERY,
  ISSUE_QUERY,
  PULL_QUERY,
  PULL_COMPARISON_QUERY,
  PULL_READINESS_QUERY,
} from "./github-queries.ts";
import {
  againstBaseTip,
  comparisonMoved,
  reviewEvidence,
} from "./github-readiness.ts";
import {
  CLOSING_OPERATION,
  CLOSING_QUERY,
  withWholeClosing,
} from "./github-closing-pages.ts";
import { type PullRead, pullComparison } from "./github-pull-pages.ts";
import {
  createPullParts,
  gatherPull,
  type PullAsk,
  type PullParts,
  pullReadFailure,
} from "./github-pull-parts.ts";
import { RETRY_PAGE } from "./issue-listing.ts";
import { createReviewPermissionCache } from "./github-review-permission.ts";
import type {
  GithubEpicChildren,
  GithubReader,
  GithubReaderOptions,
  GithubRepository,
  ManagedBase,
  RepositoryPolicy,
} from "./github-reader-types.ts";
import { answerErrors } from "./graphql.ts";
import {
  type Found,
  type Located,
  locate,
  type Sought,
} from "./github-locate.ts";
import {
  type PageRequest,
  type ReadOutcome,
  startRead,
  type TargetAnswer,
  unread,
  withPullSendEvidence,
} from "./read.ts";
import {
  type ParsedTarget,
  parseTarget,
  scopeNamespace,
  targetNamespace,
} from "./targets.ts";
import { commitSha, itemNumber, type Json, stated } from "./values.ts";

export type {
  GithubReader,
  GithubReaderOptions,
  GithubRepository,
  ListedIssues,
  ManagedBase,
} from "./github-reader-types.ts";

/** One read in progress: its pages, and the repository it asks about. */
interface Session {
  readonly forgeId: string;
  readonly epicChildren: GithubEpicChildren;
  readonly repository: GithubRepository;
  readonly pages: ReturnType<typeof startRead>;
  readonly permissions: ReturnType<typeof createReviewPermissionCache>;
  readonly comparisonFiles: boolean;
  readonly markOf: (pull: Json) => Promise<void>;
  readonly rememberHoldLabels: (
    labels: readonly string[] | null,
    observedAtMs: number,
  ) => void;
  readonly keepPriorities: KeepPriorities;
  readonly rememberPolicy: (
    policy: RepositoryPolicy,
    observedAtMs: number,
  ) => void;
  /** Whether another line may have opened this pull request. */
  readonly isTakenOver: (number: number) => boolean;
  readonly comparisons: Map<string, ChangedFiles>;
  readonly catalogs: CatalogCache;
  readonly parts: PullParts<Found>;
}

const address = ({ owner, name }: GithubRepository) => ({ owner, name });

/** Ask for one item and find it in the answer. */
async function seek(
  { pages, repository }: Session,
  request: PageRequest,
  sought: Sought,
): Promise<ReadOutcome<Located>> {
  const variables = { ...address(repository), ...request.variables };
  const answer = await pages.page({ ...request, variables });
  return measureLoopWork(() =>
    answer.ok
      ? (pullQueryFailure(answer.value, sought.field) ??
        locate(answer.value, repository, sought))
      : answer,
  );
}

function factContext(
  { forgeId, repository, pages }: Session,
  { repo, partial }: Found,
): GithubContext {
  const { repositoryId } = repository;
  return {
    forgeId,
    repositoryId,
    repo,
    partial,
    observedAtMs: pages.startedAtMs,
  };
}

async function withFileModes(
  session: Session,
  { inventory, files, baseTree }: NonNullable<ReturnType<typeof changedFiles>>,
  globs: readonly string[],
  headTarget: Json | undefined,
) {
  const candidates = measureLoopWork(() => exceptionCandidates(files, globs));
  if (!candidates.length) return inventory;
  const headTree = commitSha(object(headTarget?.tree)?.oid);
  if (!baseTree || !headTree || headTarget?.oid !== inventory.headSha)
    return null;

  const hasGlobExclusions = globs.some((glob) => glob.startsWith("!"));

  async function treeAt(head: string) {
    const reply = await session.pages.page({
      operation: TREE_OPERATION,
      query: "",
      variables: {
        ...address(session.repository),
        base: inventory.baseSha,
        head,
      },
    });
    if (!reply.ok) return { kind: "error" as const };
    return measureLoopWork(() => {
      if (isTruncatedTree(reply.value.data, head))
        return { kind: "truncated" as const };
      const modes = comparisonTree(reply.value.data, head);
      return modes
        ? { kind: "tree" as const, modes }
        : { kind: "error" as const };
    });
  }
  const before = await treeAt(baseTree);
  if (before.kind === "error") return null;
  if (before.kind === "truncated") return hasGlobExclusions ? null : inventory;
  const after = await treeAt(headTree);
  if (after.kind === "error") return null;
  if (after.kind === "truncated") return hasGlobExclusions ? null : inventory;
  return measureLoopWork(() => ({
    ...inventory,
    regularPaths: regularPaths(candidates, before.modes, after.modes),
  }));
}

/** Whether a later look at an open pull still shows the comparison read. */
function stillCompares(current: ReadOutcome<Located>, found: Found): boolean {
  if (!current.ok || current.value.kind !== "item" || current.value.partial)
    return false;
  const now = againstBaseTip(current.value.item);
  return (
    now.state === "OPEN" &&
    !comparisonMoved(now) &&
    pullComparison(now) === pullComparison(found.item)
  );
}

/** Where a verified comparison is kept: the protected paths decide which file
 * modes were read. */
function comparisonKey(
  session: Session,
  number: number,
  readiness: PullReadinessFacts,
) {
  const globs = readiness.policy?.dashboardMerge?.protectedGlobs ?? [];
  return JSON.stringify([session.repository.repositoryId, number, globs]);
}

/** The read with the change areas of its verified comparison. They are read
 * last, so that their read cannot cost the pull a required one. Areas whose
 * read failed are asked again. */
async function withAreas(
  session: Session,
  number: number,
  answer: ReadOutcome<TargetAnswer>,
): Promise<ReadOutcome<TargetAnswer>> {
  if (!answer.ok || answer.value.kind !== "found") return answer;
  const readiness = answer.value.pullReadiness;
  const inventory = readiness?.changedFiles;
  if (!readiness || !inventory || !areasUnread(inventory)) return answer;
  const areas = await readChangeAreas(
    session.pages,
    session.repository,
    inventory,
    session.catalogs,
  );
  const whole = { ...inventory, areas };
  const key = comparisonKey(session, number, readiness);
  if (session.comparisons.get(key) === inventory)
    rememberComparison(session.comparisons, key, whole);
  return ok({
    ...answer.value,
    pullReadiness: { ...readiness, changedFiles: whole },
  });
}

async function withChangedFiles(
  session: Session,
  number: number,
  found: Found,
  answer: ReadOutcome<TargetAnswer>,
): Promise<ReadOutcome<TargetAnswer>> {
  if (
    !answer.ok ||
    answer.value.kind !== "found" ||
    !answer.value.pullReadiness ||
    found.item.state !== "OPEN"
  )
    return answer;
  const headSha = commitSha(found.item.headRefOid);
  const baseSha = commitSha(found.item.baseRefOid);
  if (!headSha || !baseSha) return pullReadFailure("source-moved", true);
  const globs =
    answer.value.pullReadiness.policy?.dashboardMerge?.protectedGlobs ?? [];
  const cacheKey = comparisonKey(session, number, answer.value.pullReadiness);
  const cached = session.comparisons.get(cacheKey);
  const known =
    cached?.headSha === headSha && cached.baseSha === baseSha
      ? cached
      : undefined;
  if (known)
    return ok({
      ...answer.value,
      pullReadiness: { ...answer.value.pullReadiness, changedFiles: known },
    });
  const files = await session.pages.page({
    operation: COMPARE_OPERATION,
    query: "",
    variables: { ...address(session.repository), base: baseSha, head: headSha },
  });
  const compare = files.ok ? files.value.data : undefined;
  const changed = measureLoopWork(() =>
    changedFiles(compare, { headSha, baseSha }),
  );
  const pinned =
    changed &&
    (await withFileModes(
      session,
      changed,
      globs,
      object(object(found.item.headTreeRef)?.target),
    ));
  if (pinned) {
    const current = await seek(
      session,
      {
        operation: "JigPullComparison",
        query: PULL_COMPARISON_QUERY,
        variables: { number },
      },
      { field: "pullRequest", id: "number", value: number },
    );
    if (!measureLoopWork(() => stillCompares(current, found)))
      return pullReadFailure("source-moved", true);
    rememberComparison(session.comparisons, cacheKey, pinned);
  }
  return ok({
    ...answer.value,
    pullReadiness: { ...answer.value.pullReadiness, changedFiles: pinned },
  });
}

const mayHaveEarlierFollowup = (session: Session, number: number, pull: Json) =>
  session.isTakenOver(number) || configuredMerge(pull, session.repository);

async function finishPull(
  session: Session,
  number: number,
  found: Found,
  read: PullRead<Found>,
) {
  const answer = await finishPullFacts(session, number, found, read);
  return session.comparisonFiles ? withAreas(session, number, answer) : answer;
}

async function finishPullFacts(
  session: Session,
  number: number,
  found: Found,
  read: PullRead<Found>,
) {
  await measureLoopWork(() => session.markOf(found.item));
  let answer = measureLoopWork(() => read.finish(session, found));
  if (session.comparisonFiles)
    answer = await withChangedFiles(session, number, found, answer);
  if (!answer.ok || answer.value.kind !== "found") return answer;
  // A pull's policy is its own base branch's merge policy: the repository's
  // hold labels come only from reads of the managed base branch.
  let readiness = answer.value.pullReadiness;
  if (readiness && mayHaveEarlierFollowup(session, number, found.item)) {
    const line = await measureLoopWork(() =>
      readEarlierLine(
        session.pages,
        address(session.repository),
        session.repository.repositoryId,
        found.item,
      ),
    );
    if (!line.ok) return line;
    const author = authorOf(found.item);
    readiness = {
      ...readiness,
      earlierLine: line.value,
      ...(author === undefined ? {} : { author }),
    };
    answer = ok({ ...answer.value, pullReadiness: readiness });
  }
  if (!readiness || found.item.state !== "OPEN") return answer;
  const permission = (list: "threads" | "answers") =>
    session.permissions(
      session.repository.repositoryId,
      session.pages,
      number,
      list,
    );
  const current = readiness;
  const summarized = await measureLoopWork(() =>
    withSummaryFindings(
      current,
      found.item,
      read.threads.nodes,
      read.timeline,
      permission("answers"),
    ),
  );
  const evidence = summarized.points
    ? await measureLoopWork(() =>
        reviewEvidence(read.threads.nodes, permission("threads")),
      )
    : {};
  return ok({
    ...answer.value,
    pullReadiness: { ...summarized, ...evidence },
  });
}

async function readPullPages(
  session: Session,
  number: number,
  managed: boolean,
  firstPage?: ReadOutcome<Located>,
): Promise<ReadOutcome<TargetAnswer>> {
  const { pages, repository } = session;
  const operation = managed ? "JigPullReadiness" : "JigPull";
  const query = managed ? PULL_READINESS_QUERY : PULL_QUERY;
  const sought = { field: "pullRequest", id: "number", value: number } as const;
  const ask: PullAsk<Found> = {
    key: `${repository.repositoryId}:${number}:${managed}`,
    managed,
    page: (cursors) =>
      seek(
        session,
        { operation, query, variables: { number, ...cursors } },
        sought,
      ),
    async replay(request) {
      const variables = {
        ...address(repository),
        number,
        ...request.variables,
      };
      const answer = await pages.page({ ...request, variables });
      if (!answer.ok) return answer;
      const failure = pullQueryFailure(answer.value, sought.field);
      if (failure) return failure;
      const enclosing = visibleRepository(answer.value, repository);
      return answerErrors(answer.value).length > 0
        ? unread("incomplete-read")
        : ok(enclosing?.pullRequest);
    },
    async finish(found, read: PullRead<Found>) {
      const whole = await withWholeClosing(found.item, (closing) =>
        seek(
          session,
          {
            operation: CLOSING_OPERATION,
            query: CLOSING_QUERY,
            variables: { number, closing },
          },
          sought,
        ),
      );
      if (!whole.ok) return whole;
      read.complete(whole.value);
      return finishPull(session, number, { ...found, item: whole.value }, read);
    },
    generation: () => pages.authorityGeneration,
    isCutShort: (answer) =>
      pages.deadline.expired() ||
      (!answer.ok && RETRY_PAGE.includes(answer.failure.code)),
  };
  return await gatherPull(ask, session.parts, firstPage);
}

async function readPull(
  session: Session,
  number: number,
  managed: boolean,
  firstPage?: ReadOutcome<Located>,
): Promise<ReadOutcome<TargetAnswer>> {
  const answer = await readPullPages(session, number, managed, firstPage);
  return withPullSendEvidence(answer, session.pages.lastSentAtMs, managed);
}

async function readPullBatch(
  session: Session,
  numbers: readonly number[],
  continueRead: (origin?: Parameters<typeof startRead>[3]) => Session,
): Promise<readonly ReadOutcome<TargetAnswer>[]> {
  const page = await session.pages.page({
    operation: "JigPullBatch",
    query: pullBatchQuery(numbers),
    variables: address(session.repository),
  });
  const { lastSentAtMs } = session.pages;
  if (!page.ok && !BATCH_RETRY.includes(page.failure.code))
    return numbers.map(() => withPullSendEvidence(page, lastSentAtMs, true));
  const retry = (number: number) =>
    readPull(continueRead({ lastSentAtMs }), number, true);
  const answers: ReadOutcome<TargetAnswer>[] = [];
  for (const [index, number] of numbers.entries()) {
    if (!page.ok) {
      answers.push(await retry(number));
      continue;
    }
    const first = measureLoopWork(() => {
      const alias = pullPage(page.value, index);
      return (
        pullQueryFailure(alias, "pullRequest") ??
        locate(alias, session.repository, {
          field: "pullRequest",
          id: "number",
          value: number,
        })
      );
    });
    const origin = {
      startedAtMs: session.pages.startedAtMs,
      authorityGeneration: page.value.authorityGeneration,
      lastSentAtMs,
    };
    answers.push(
      first.ok
        ? await readPull(continueRead(origin), number, true, first)
        : await retry(number),
    );
  }
  return answers;
}

async function readIssue(
  session: Session,
  number: number,
): Promise<ReadOutcome<TargetAnswer>> {
  const located = await seek(
    session,
    {
      operation: "JigIssue",
      query: ISSUE_QUERY,
      variables: { number, policy: issuePolicyRef(session.repository) },
    },
    { field: "issue", id: "number", value: number },
  );
  if (!located.ok) return located;
  if (located.value.kind === "absent") return ok(located.value);
  const { item, priority, priorityGap, holdLabels, policy } = located.value;
  const observedAtMs = session.pages.startedAtMs;
  if (holdLabels !== undefined)
    session.rememberHoldLabels(holdLabels, observedAtMs);
  const facts = issueFacts(item, factContext(session, located.value), priority);
  if (!facts) return unread("invalid-reply");
  const epicWork = await readGithubEpicWork(
    session.pages,
    session.repository,
    item,
    policy,
    (repositoryId, numbers) =>
      repositoryId === session.repository.repositoryId
        ? readEpicChildFacts(session.pages, session.repository, numbers)
        : session.epicChildren(
            repositoryId,
            numbers,
            session.pages.deadline.signal,
            session.pages.deadline.remainingMs(),
          ),
  );
  const issueType = issueTypeName(item);
  return ok({
    ...facts,
    ...(epicWork === undefined ? {} : { epicWork }),
    ...(issueType === undefined
      ? { issueTypeUnread: true as const }
      : { issueType }),
    ...stated("priorityGap", priorityGap),
    ...(holdLabels !== undefined
      ? {
          repoHoldLabels: {
            repositoryId: session.repository.repositoryId,
            holdLabels,
            observedAtMs,
          },
        }
      : {}),
  });
}

async function readCommit(
  session: Session,
  sha: string,
): Promise<ReadOutcome<TargetAnswer>> {
  const located = await seek(
    session,
    { operation: "JigCommit", query: COMMIT_QUERY, variables: { sha } },
    { field: "object", id: "oid", value: sha },
  );
  if (!located.ok) return located;
  if (located.value.kind === "absent") return ok(located.value);
  const { item, partial } = located.value;
  if (partial) return unread("invalid-reply");
  const contexts = checksOf(item);
  const facts =
    contexts && commitFacts(contexts, sha, factContext(session, located.value));
  return facts ? ok(facts) : unread("incomplete-read");
}

/** Start an unknown pull with the ordinary read. A listed author's merge
 * needs the governed comments and merge facts used for a follow-up. */
async function readDiscoveredPull(session: Session, number: number) {
  const first = await seek(
    session,
    {
      operation: "JigPull",
      query: PULL_QUERY,
      variables: { number, threads: null, history: null },
    },
    { field: "pullRequest", id: "number", value: number },
  );
  return first.ok &&
    first.value.kind === "item" &&
    configuredMerge(first.value.item, session.repository)
    ? readPull(session, number, true)
    : readPull(session, number, false, first);
}

async function readTarget(
  session: Session,
  parsed: ParsedTarget,
  isManaged: (repository: GithubRepository, number: number) => boolean,
): Promise<ReadOutcome<TargetAnswer>> {
  switch (parsed.kind) {
    case "pull": {
      const { prNumber } = parsed;
      const managed =
        session.isTakenOver(prNumber) ||
        isManaged(session.repository, prNumber);
      return !managed && session.repository.takeOverAuthors?.length
        ? readDiscoveredPull(session, prNumber)
        : readPull(session, prNumber, managed);
    }
    case "commit":
      return await readCommit(session, parsed.headSha);
    case "issue":
      return await readIssue(session, Number(parsed.itemId));
  }
}

export function createGithubReader(options: GithubReaderOptions): GithubReader {
  const { forgeId, repositories, governed } = options;
  const issues = trackerPartition(forgeId);
  const byId = new Map(
    repositories.map((known) => [known.repositoryId, known]),
  );
  const byPartition = new Map(
    repositories.map((known) => [
      repoPartition(forgeId, known.repositoryId),
      known,
    ]),
  );

  /** A tracker partition holds the issues of every repository of the forge, so
   * the namespace names the one an issue is in. */
  function repositoryOf(partition: string, namespace: string | null) {
    return partition === issues
      ? byId.get(namespace ?? "")
      : byPartition.get(partition);
  }

  const subject = ({ ownerId, repositoryId }: GithubRepository) =>
    ({ kind: "repository", forgeId, ownerId, repoId: repositoryId }) as const;

  const isTakenOver = (repositoryId: string, number: number) =>
    options.isTakenOver?.(`pull:${forgeId}:${repositoryId}:${number}`) === true;
  const isManaged = (
    { repositoryId, owner, name }: GithubRepository,
    number: number,
  ) =>
    isTakenOver(repositoryId, number) ||
    options.tracksReadiness?.(`${owner}/${name}`, number) === true;

  const comparisons: Session["comparisons"] = new Map();
  const catalogs: CatalogCache = new Map();
  const parts = createPullParts<Found>(governed.clock.wallMs);
  const holdCache = createHoldLabelCache();
  const permissions = createReviewPermissionCache(governed.clock.wallMs);
  const open = (
    repository: GithubRepository,
    signal?: AbortSignal,
    origin?: Parameters<typeof startRead>[3],
    priority = false,
    delivery = false,
    additionalSubjects?: readonly ReturnType<typeof subject>[],
    timeoutMs?: number,
  ) => ({
    forgeId,
    repository,
    pages: startRead(
      {
        ...options,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(additionalSubjects ? { additionalSubjects } : {}),
        budgetKey: delivery
          ? options.deliveryBudgetKey
          : options.budgetFor?.(repository.repositoryId, priority),
        backgroundBudgetKey: options.budgetFor?.(
          repository.repositoryId,
          false,
        ),
        transport: delivery
          ? (request) => options.transport({ ...request, priority: false })
          : options.transport,
        priority,
      },
      subject(repository),
      signal,
      origin,
    ),
    comparisonFiles: options.comparisonFiles === true,
    async markOf(pull: Json) {
      const mark = hubMarkOf(subject(repository), pull);
      if (mark) await options.onHubMark?.(mark);
    },
    rememberHoldLabels(labels: readonly string[] | null, observedAtMs: number) {
      holdCache.remember(repository.repositoryId, labels, observedAtMs);
    },
    keepPriorities: priorities.keep(baseKey(repository)),
    rememberPolicy(policy: RepositoryPolicy, observedAtMs: number) {
      const key = baseKey(repository);
      // A read that began earlier may end later, and knows less.
      if (observedAtMs < (lastPolicy.get(key)?.observedAtMs ?? 0)) return;
      lastPolicy.set(key, { policy, observedAtMs });
    },
    isTakenOver: (number: number) =>
      isTakenOver(repository.repositoryId, number),
    comparisons,
    catalogs,
    parts,
    permissions,
    epicChildren: options.readEpicChildFacts ?? scopedEpicChildren,
  });

  const lastBase = new Map<string, ManagedBase>();
  // A listing of the issues reads no settings, so it leaves these alone.
  const lastSettings = new Map<string, ManagedBase>();
  const lastPolicy = new Map<
    string,
    { readonly policy: RepositoryPolicy; readonly observedAtMs: number }
  >();
  const baseKey = ({ repositoryId, baseBranch }: GithubRepository) =>
    `${repositoryId}:${baseBranch ?? ""}`;
  const rememberBase = (repository: GithubRepository, value: ManagedBase) => {
    lastBase.set(baseKey(repository), value);
  };
  const priorities = createPrioritiesCache();

  const scopedEpicChildren: GithubEpicChildren = async (
    repositoryId,
    numbers,
    signal,
    timeoutMs,
  ) => {
    const repository = byId.get(repositoryId);
    if (!repository) return unread("outside-scope");
    const pages = startRead(
      {
        ...options,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        backgroundBudgetKey: options.budgetFor?.(
          repository.repositoryId,
          false,
        ),
        priority: false,
      },
      subject(repository),
      signal,
    );
    return await readEpicChildFacts(pages, repository, numbers);
  };

  return {
    async mergedPulls(repositoryId, cursor, since, enabled, signal) {
      const repository = byId.get(repositoryId);
      return repository
        ? await listMergedPulls(
            open(repository, signal).pages,
            repository,
            cursor,
            since,
            enabled,
            visibleRepository,
          )
        : unread("outside-scope");
    },
    readEpicChildFacts: scopedEpicChildren,
    async releaseInventory(repositoryId, signal) {
      const repository = byId.get(repositoryId);
      if (!repository) return unread("outside-scope");
      // Leave time for the administration socket to send its response.
      const session = open(
        repository,
        signal,
        undefined,
        false,
        false,
        undefined,
        25_000,
      );
      const base = await readBase(session, visibleRepository);
      if (!base.ok) return base;
      const observation = {
        ...session,
        markOf: async () => undefined,
        isTakenOver: () => false,
        comparisonFiles: false,
      };
      return await readReleaseInventory(
        session.pages,
        repository,
        base.value,
        (number) => readPull(observation, number, true),
      );
    },
    async followupThreads(repositoryId, number, mergeSha, signal) {
      const repository = byId.get(repositoryId);
      if (!repository) return unread("outside-scope");
      // A launch or a finished result waits on this read.
      const answer = await seek(
        open(repository, signal, undefined, true),
        {
          operation: "JigFollowupThreads",
          query: FOLLOWUP_THREADS_QUERY,
          variables: { number },
        },
        { field: "pullRequest", id: "number", value: number },
      );
      if (!answer.ok) return answer;
      const { value } = answer;
      if (value.kind !== "item") return unread("not-visible");
      const threads = followupThreadsOf(value.item, mergeSha);
      if (value.partial || !threads) return unread("invalid-reply");
      return {
        ...answer,
        value: threads === "left-out" ? undefined : threads,
      };
    },
    subjectOf(partition, namespace) {
      const repository = repositoryOf(partition, namespace);
      return repository && subject(repository);
    },
    isManaged(target) {
      const parsed = parseTarget(target);
      if (parsed?.kind === "issue")
        return Boolean(
          options.deliveryBudgetKey && options.relabelled?.(target),
        );
      const repository = repositoryOf(
        target.partition,
        targetNamespace(target),
      );
      return (
        parsed?.kind === "pull" &&
        repository !== undefined &&
        isManaged(repository, parsed.prNumber)
      );
    },
    async read(target, signal, priority) {
      const parsed = parseTarget(target);
      const repository = repositoryOf(
        target.partition,
        targetNamespace(target),
      );
      if (!parsed || !repository) return unread("outside-scope");
      const session = open(
        repository,
        signal,
        undefined,
        priority !== undefined,
        priority === "repair" && parsed.kind === "issue",
      );
      return await readTarget(
        // A pull request is picked up only when an owner hands it over.
        priority === "pickup"
          ? { ...session, isTakenOver: () => true }
          : session,
        parsed,
        isManaged,
      );
    },
    async readPulls(repositoryId, targets, signal) {
      const repository = byId.get(repositoryId);
      if (!repository) return targets.map(() => unread("outside-scope"));
      const session = open(repository, signal);
      const numbers = targets.flatMap((target) => {
        const parsed = parseTarget(target);
        return parsed?.kind === "pull" &&
          itemNumber(parsed.prNumber) !== undefined &&
          byPartition.get(target.partition) === repository
          ? [parsed.prNumber]
          : [];
      });
      if (numbers.length !== targets.length || numbers.length > PULL_BATCH_SIZE)
        return targets.map(() => unread("outside-scope"));
      if (numbers.length < 2)
        return Promise.all(
          numbers.map((number) => readPull(session, number, true)),
        );
      return readPullBatch(session, numbers, (origin) =>
        open(repository, signal, origin),
      );
    },
    readMergeability: (requests, signal, onInvalid) =>
      readRepositoryMergeability(
        requests,
        byId,
        (first, others) =>
          open(first, signal, undefined, false, false, others.map(subject))
            .pages,
        onInvalid,
      ),
    async openIssues(repositoryId, cursor, signal) {
      const repository = byId.get(repositoryId);
      return repository
        ? await listOpenIssues(open(repository, signal), cursor, (base) =>
            rememberBase(repository, base),
          )
        : unread("outside-scope");
    },
    async base(repository, signal) {
      const session = open(repository, signal, undefined, true);
      const answer = await readBase(session, visibleRepository);
      await options.onManagedBase?.(
        repository,
        answer.ok ? answer.value : null,
        session.pages.startedAtMs,
      );
      if (answer.ok) {
        rememberBase(repository, answer.value);
        lastSettings.set(baseKey(repository), answer.value);
      } else if (answer.failure.code === "invalid-reply")
        lastSettings.delete(baseKey(repository));
      return answer;
    },
    knownBase: (repository) => lastBase.get(baseKey(repository)),
    knownPolicy: (repository) => lastPolicy.get(baseKey(repository))?.policy,
    knownSettings: (repository) => lastSettings.get(baseKey(repository)),
    knownPriorities: (repository) => priorities.get(baseKey(repository)),
    holdLabels: holdCache.get,
    holdLabelsObservedAtMs: holdCache.observedAtMs,
    async repoIcon(repositoryId, signal) {
      const repository = byId.get(repositoryId);
      return repository
        ? await readRepositoryIcon(open(repository, signal).pages, repository)
        : unread("outside-scope");
    },
    async list(partition, scope, cursor, signal, openOnly) {
      const repository = repositoryOf(partition, scopeNamespace(scope));
      return repository
        ? await listItems(
            open(repository, signal),
            scope.kind,
            cursor,
            openOnly,
          )
        : unread("outside-scope");
    },
  };
}
