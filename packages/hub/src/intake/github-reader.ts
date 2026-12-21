// Scope: the trusted GitHub reader (OP-SRC-03): pull requests, issues and the
// checks of a commit, each bound to the repository's stable ID.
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
import { ok } from "../core/outcome.ts";
import {
  PULL_BATCH_SIZE,
  pullBatchQuery,
  pullPage,
} from "./github-pull-batch.ts";
import { object } from "../server/wire.ts";
import { repoPartition, trackerPartition } from "../storage/records.ts";
import type {
  CoverageGapReason,
  InventoryScope,
} from "../storage/source-model.ts";
import {
  commitFacts,
  type GithubContext,
  issueFacts,
  pullFacts,
} from "./github-facts.ts";
import {
  baseAt,
  createHoldLabelCache,
  issuePolicyRef,
  locateHoldLabels,
  readBase,
} from "./github-base.ts";
import {
  type PrioritiesFile,
  prioritiesFile,
  prioritiesRecordError,
  prioritiesRef,
} from "./github-priorities-record.ts";
import { authorOf, readEarlierLine } from "./github-earlier-line.ts";
import { hubMarkOf } from "./github-hub-mark.ts";
import { readRepositoryIcon } from "./github-repo-icon.ts";
import {
  failedListedPriority,
  issuePriority,
  issuePriorityError,
  listedIssue,
  priorityPolicyError,
  readIssuePriority,
} from "./github-priority.ts";
import {
  FOLLOWUP_THREADS_QUERY,
  followupThreadsOf,
} from "./github-followup-threads.ts";
import {
  COMMIT_QUERY,
  ISSUE_QUERY,
  ISSUES_QUERY,
  OPEN_ISSUES_QUERY,
  OPEN_PULLS_QUERY,
  PULL_QUERY,
  PULL_COMPARISON_QUERY,
  PULL_READINESS_QUERY,
  PULLS_QUERY,
  REPAIR_ISSUES_QUERY,
} from "./github-queries.ts";
import {
  againstBaseTip,
  comparisonMoved,
  readReadiness,
  reviewEvidence,
  reviewPoints,
} from "./github-readiness.ts";
import { createReviewPermissionCache } from "./github-review-permission.ts";
import type {
  GithubReader,
  GithubReaderOptions,
  GithubRepository,
  ListedIssues,
  ManagedBase,
} from "./github-reader-types.ts";
import {
  answerErrors,
  below,
  Gathered,
  nodesOf,
  members,
  missing,
  nextCursor,
  withoutFailed,
} from "./graphql.ts";
import {
  type InventoryAnswer,
  type PageReader,
  type PageRequest,
  type ReadOutcome,
  type SourceAnswer,
  type SourcePage,
  startRead,
  type TargetAnswer,
  unread,
} from "./read.ts";
import {
  type ParsedTarget,
  parseTarget,
  scopeNamespace,
  targetNamespace,
} from "./targets.ts";
import { commitSha, itemNumber, type Json, stableId } from "./values.ts";

export type {
  GithubReader,
  GithubReaderOptions,
  GithubRepository,
  ListedIssues,
  ManagedBase,
} from "./github-reader-types.ts";

/** The most pages one item may take before its read counts as incomplete. */
const MAX_PAGES = 20;

type Found = {
  readonly kind: "item";
  readonly item: Json;
  readonly repo: string;
  readonly partial: boolean;
  readonly policy: unknown;
  readonly priority: number | null | undefined;
  readonly holdLabels: readonly string[] | null | undefined;
};
type Located = Found | Extract<TargetAnswer, { readonly kind: "absent" }>;

/** The expected repository in an answer. A missing one, another repository
 * under the same name, or the same repository under another owner (it was
 * transferred) means the expected one is not visible. */
function visible(
  answer: SourceAnswer,
  repository: GithubRepository,
): Json | undefined {
  const found = object(object(answer.data)?.repository);
  return found &&
    stableId(found.databaseId) === repository.repositoryId &&
    stableId(object(found.owner)?.databaseId) === repository.ownerId
    ? found
    : undefined;
}

/** Where an answer holds one item, and the ID it must carry there. */
interface Sought {
  readonly field: "pullRequest" | "issue" | "object";
  readonly id: "number" | "oid";
  readonly value: string | number;
}

/** Where a pull's answer holds the policy file of its base commit. */
const POLICY_FILE = ["repository", "pullRequest", "baseRef", "target", "file"];

/**
 * Find one item. Only an answer that shows the expected repository and says
 * that the item does not exist makes it absent. Any other error on the way to
 * the item, or a silent null, leaves the question open.
 */
function locate(
  answer: SourcePage,
  repository: GithubRepository,
  { field, id, value }: Sought,
): ReadOutcome<Located> {
  const enclosing = visible(answer, repository);
  if (!enclosing) return unread("not-visible");
  // GitHub reports a file that the commit does not hold as an error. That is a
  // whole answer: the base has no policy of its own.
  const allErrors = answerErrors(answer);
  const optional =
    field === "issue" ? allErrors.filter(issuePriorityError) : [];
  const errors = allErrors.filter(
    (error) => !missing(error, POLICY_FILE) && !optional.includes(error),
  );
  const path = ["repository", field];
  const found = object(enclosing[field]);
  if (found) {
    const repo = String(enclosing.nameWithOwner).toLowerCase();
    const item = withoutFailed(found, errors, path);
    const policyFile = object(object(item.baseRef)?.target)?.file;
    return item[id] === value && errors.every((error) => below(error, path))
      ? ok({
          kind: "item",
          item,
          repo,
          partial: errors.length > 0,
          priority:
            field === "issue"
              ? readIssuePriority(enclosing, item, optional)
              : undefined,
          holdLabels: locateHoldLabels(enclosing, optional, field === "issue"),
          policy: policyFile === null ? null : object(policyFile)?.object,
        })
      : unread("invalid-reply");
  }
  if (enclosing[field] !== null) return unread("invalid-reply");
  const { authorityGeneration } = answer;
  return errors.length > 0 && errors.every((error) => missing(error, path))
    ? ok({ kind: "absent", authorityGeneration })
    : unread("not-visible");
}

/** What every page of one pull must agree on: both compared commits, the base
 * branch, and that nothing else about the pull changed. */
function comparison(pull: Json): string {
  return JSON.stringify([
    pull.headRefOid,
    pull.headRefName,
    object(pull.headRepository)?.databaseId,
    pull.baseRefOid,
    pull.baseRefName,
    pull.updatedAt,
  ]);
}

/** One read in progress: its pages, and the repository it asks about. */
interface Session {
  readonly forgeId: string;
  readonly repository: GithubRepository;
  readonly pages: PageReader;
  readonly permissions: ReturnType<typeof createReviewPermissionCache>;
  readonly comparisonFiles: boolean;
  readonly markOf: (pull: Json) => Promise<void>;
  readonly rememberHoldLabels: (
    labels: readonly string[] | null,
    observedAtMs: number,
  ) => void;
  /** Whether another line may have opened this pull request. */
  readonly isTakenOver: (number: number) => boolean;
  readonly comparisons: Map<string, ChangedFiles>;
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
  return answer.ok ? locate(answer.value, repository, sought) : answer;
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

/** The pages of one pull, which must all describe one comparison. */
class PullRead {
  readonly threads = new Gathered();
  readonly timeline = new Gathered();
  #compared: string | undefined;
  #partial = false;
  #multiplePages = false;
  #readiness: ReturnType<typeof readReadiness> | undefined;
  #readinessSnapshot: string | undefined;

  readonly #managed: boolean;

  constructor(managed: boolean) {
    this.#managed = managed;
  }

  #compareReadiness(pull: Json, policy: unknown): boolean {
    if (comparisonMoved(pull)) return false;
    const readiness = readReadiness(pull, policy);
    const {
      threadsComplete: _threadsComplete,
      fingerprint: _fingerprint,
      ...sameAcrossPages
    } = readiness;
    const snapshot = JSON.stringify([
      sameAcrossPages,
      pull.isDraft,
      pull.state,
      pull.reviewDecision,
    ]);
    this.#readinessSnapshot ??= snapshot;
    this.#readiness = readiness;
    return snapshot === this.#readinessSnapshot;
  }

  /** The page as this read compares it. */
  compared(found: Found): Found {
    return this.#managed
      ? { ...found, item: againstBaseTip(found.item) }
      : found;
  }

  /** Take one page. Answers why the pages are not whole, if they are not. */
  take({ item: pull, partial, policy }: Found): CoverageGapReason | undefined {
    const compared = comparison(pull);
    this.#multiplePages = this.#compared !== undefined;
    this.#compared ??= compared;
    if (compared !== this.#compared) return "source-moved";
    if (this.#managed && !this.#compareReadiness(pull, policy))
      return "source-moved";
    this.#partial ||= partial;
    return this.threads.add(pull.reviewThreads) &&
      this.timeline.add(pull.timelineItems)
      ? undefined
      : "incomplete-read";
  }

  finish(session: Session, found: Found): ReadOutcome<TargetAnswer> {
    const facts = pullFacts(
      {
        pull: found.item,
        threads: this.threads.nodes,
        timeline: this.timeline.nodes,
      },
      factContext(session, { ...found, partial: this.#partial }),
    );
    if (!facts) return unread("invalid-reply");
    return ok(
      this.#readiness
        ? {
            ...facts,
            pullReadiness: {
              ...this.#readiness,
              points: reviewPoints(found.item, this.threads.nodes),
              threadsComplete:
                !this.#multiplePages && this.#readiness.threadsComplete,
            },
          }
        : facts,
    );
  }

  get done(): boolean {
    return this.threads.done && this.timeline.done;
  }
}

function pullReadFailure(reason: CoverageGapReason, managed: boolean) {
  const answer = unread(reason);
  return reason === "source-moved" && managed
    ? {
        ...answer,
        failure: { ...answer.failure, retireReadiness: true as const },
      }
    : answer;
}

async function withFileModes(
  session: Session,
  { inventory, files, baseTree }: NonNullable<ReturnType<typeof changedFiles>>,
  globs: readonly string[],
  headTarget: Json | undefined,
) {
  const candidates = exceptionCandidates(files, globs);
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
    if (isTruncatedTree(reply.value.data, head))
      return { kind: "truncated" as const };
    const modes = comparisonTree(reply.value.data, head);
    return modes
      ? { kind: "tree" as const, modes }
      : { kind: "error" as const };
  }
  const before = await treeAt(baseTree);
  if (before.kind === "error") return null;
  if (before.kind === "truncated") return hasGlobExclusions ? null : inventory;
  const after = await treeAt(headTree);
  if (after.kind === "error") return null;
  if (after.kind === "truncated") return hasGlobExclusions ? null : inventory;
  return {
    ...inventory,
    regularPaths: regularPaths(candidates, before.modes, after.modes),
  };
}

/** Whether a later look at an open pull still shows the comparison read. */
function stillCompares(current: ReadOutcome<Located>, found: Found): boolean {
  if (!current.ok || current.value.kind !== "item" || current.value.partial)
    return false;
  const now = againstBaseTip(current.value.item);
  return (
    now.state === "OPEN" &&
    !comparisonMoved(now) &&
    comparison(now) === comparison(found.item)
  );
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
  // The protected paths decide which file modes were read.
  const globs =
    answer.value.pullReadiness.policy?.dashboardMerge?.protectedGlobs ?? [];
  const cacheKey = JSON.stringify([
    session.repository.repositoryId,
    number,
    globs,
  ]);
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
  const changed = changedFiles(compare, { headSha, baseSha });
  const inventory =
    changed &&
    (await withFileModes(
      session,
      changed,
      globs,
      object(object(found.item.headTreeRef)?.target),
    ));
  if (inventory) {
    const current = await seek(
      session,
      {
        operation: "JigPullComparison",
        query: PULL_COMPARISON_QUERY,
        variables: { number },
      },
      { field: "pullRequest", id: "number", value: number },
    );
    if (!stillCompares(current, found))
      return pullReadFailure("source-moved", true);
    rememberComparison(session.comparisons, cacheKey, inventory);
  }
  return ok({
    ...answer.value,
    pullReadiness: { ...answer.value.pullReadiness, changedFiles: inventory },
  });
}

async function finishPull(
  session: Session,
  number: number,
  found: Found,
  read: PullRead,
) {
  await session.markOf(found.item);
  let answer = read.finish(session, found);
  if (session.comparisonFiles)
    answer = await withChangedFiles(session, number, found, answer);
  if (!answer.ok || answer.value.kind !== "found") return answer;
  // A pull's policy is its own base branch's merge policy: the repository's
  // hold labels come only from reads of the managed base branch.
  let readiness = answer.value.pullReadiness;
  if (readiness && session.isTakenOver(number)) {
    const line = await readEarlierLine(
      session.pages,
      address(session.repository),
      session.repository.repositoryId,
      found.item,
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
  if (!readiness?.points || found.item.state !== "OPEN") return answer;
  const permission = session.permissions(
    session.repository.repositoryId,
    session.pages,
    number,
  );
  const evidence = await reviewEvidence(read.threads.nodes, permission);
  return ok({ ...answer.value, pullReadiness: { ...readiness, ...evidence } });
}

async function readPull(
  session: Session,
  number: number,
  managed: boolean,
  firstPage?: ReadOutcome<Located>,
): Promise<ReadOutcome<TargetAnswer>> {
  const operation = managed ? "JigPullReadiness" : "JigPull";
  const query = managed ? PULL_READINESS_QUERY : PULL_QUERY;
  const read = new PullRead(managed);
  const { threads, timeline } = read;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const variables = {
      number,
      threads: threads.cursor,
      history: timeline.cursor,
    };
    const located =
      firstPage ??
      (await seek(
        session,
        { operation, query, variables },
        { field: "pullRequest", id: "number", value: number },
      ));
    firstPage = undefined;
    if (!located.ok) return located;
    // A pull that disappears between two pages settles nothing.
    if (located.value.kind === "absent")
      return page === 0
        ? ok(located.value)
        : pullReadFailure("source-moved", managed);
    const found = read.compared(located.value);
    const broken = read.take(found);
    if (broken) return pullReadFailure(broken, managed);
    if (read.done) return finishPull(session, number, found, read);
  }
  return unread("incomplete-read");
}

/** Failures of a query for several pulls that one pull alone may not meet. */
const BATCH_ONLY: readonly CoverageGapReason[] = [
  "invalid-reply",
  "deadline-passed",
];

/** Read several pulls by one query. A pull it does not show is read again
 * alone, because the query can fail for its size or for another pull in it. */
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
  if (!page.ok && !BATCH_ONLY.includes(page.failure.code))
    return numbers.map(() => page);
  const answers: ReadOutcome<TargetAnswer>[] = [];
  for (const [index, number] of numbers.entries()) {
    if (!page.ok) {
      answers.push(await readPull(continueRead(), number, true));
      continue;
    }
    const first = locate(pullPage(page.value, index), session.repository, {
      field: "pullRequest",
      id: "number",
      value: number,
    });
    const origin = {
      startedAtMs: session.pages.startedAtMs,
      authorityGeneration: page.value.authorityGeneration,
    };
    answers.push(
      first.ok
        ? await readPull(continueRead(origin), number, true, first)
        : await readPull(continueRead(), number, true),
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
  const { item, priority, holdLabels } = located.value;
  const observedAtMs = session.pages.startedAtMs;
  if (holdLabels !== undefined)
    session.rememberHoldLabels(holdLabels, observedAtMs);
  const facts = issueFacts(item, factContext(session, located.value), priority);
  return facts
    ? ok({
        ...facts,
        ...(holdLabels !== undefined
          ? {
              repoHoldLabels: {
                repositoryId: session.repository.repositoryId,
                holdLabels,
                observedAtMs,
              },
            }
          : {}),
      })
    : unread("invalid-reply");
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

/** Every check of a commit, or undefined when one answer does not hold them
 * all. GitHub answers null for a commit that has none. */
function checksOf(commit: Json): readonly unknown[] | undefined {
  if (commit.statusCheckRollup === null) return [];
  const contexts = members(
    object(commit.statusCheckRollup)?.contexts,
    (check) => check,
    100,
  );
  return contexts.complete ? contexts.values : undefined;
}

async function readTarget(
  session: Session,
  parsed: ParsedTarget,
  isManaged: (repository: GithubRepository, number: number) => boolean,
): Promise<ReadOutcome<TargetAnswer>> {
  switch (parsed.kind) {
    case "pull":
      return await readPull(
        session,
        parsed.prNumber,
        session.isTakenOver(parsed.prNumber) ||
          isManaged(session.repository, parsed.prNumber),
      );
    case "commit":
      return await readCommit(session, parsed.headSha);
    case "issue":
      return await readIssue(session, Number(parsed.itemId));
  }
}

const LISTS = {
  pulls: { operation: "JigPulls", query: PULLS_QUERY, field: "pullRequests" },
  issues: { operation: "JigIssues", query: ISSUES_QUERY, field: "issues" },
} as const;

const OPEN_LISTS = {
  pulls: {
    operation: "JigOpenPulls",
    query: OPEN_PULLS_QUERY,
    field: "pullRequests",
  },
  issues: {
    operation: "JigRepairIssues",
    query: REPAIR_ISSUES_QUERY,
    field: "issues",
  },
} as const;

async function listItems(
  { pages, repository }: Session,
  kind: InventoryScope["kind"],
  cursor: string | null,
  openOnly = false,
): Promise<ReadOutcome<InventoryAnswer>> {
  const { operation, query, field } = (openOnly ? OPEN_LISTS : LISTS)[kind];
  const variables = { ...address(repository), cursor };
  const answer = await pages.page({ operation, query, variables });
  if (!answer.ok) return answer;
  const enclosing = visible(answer.value, repository);
  if (!enclosing) return unread("not-visible");
  const list = enclosing[field];
  const next = nextCursor(list);
  const numbers = nodesOf(list)?.map((node) =>
    itemNumber(object(node)?.number),
  );
  // A member this answer hides could be any item, so the page is not whole.
  const whole =
    answerErrors(answer.value).length === 0 && !numbers?.includes(undefined);
  const { authorityGeneration } = answer.value;
  return whole && numbers && next !== undefined
    ? ok({ authorityGeneration, presentIds: numbers.map(String), next })
    : unread("incomplete-read");
}

async function listOpenIssues(
  { pages, repository, rememberHoldLabels }: Session,
  cursor: string | null,
  onBase?: (base: ManagedBase) => void,
  onPriorities?: (file: PrioritiesFile | undefined) => void,
): Promise<ReadOutcome<ListedIssues>> {
  const answer = await pages.page({
    operation: "JigOpenIssues",
    query: OPEN_ISSUES_QUERY,
    variables: {
      ...address(repository),
      cursor,
      policy: issuePolicyRef(repository),
      priorities: prioritiesRef(repository.baseBranch),
      ref: `refs/heads/${repository.baseBranch ?? "HEAD"}`,
    },
  });
  if (!answer.ok) return answer;
  const enclosing = visible(answer.value, repository);
  if (!enclosing) return unread("not-visible");
  const errors = answerErrors(answer.value);
  const holdLabels = locateHoldLabels(enclosing, errors);
  const observedAtMs = pages.startedAtMs;
  const base = baseAt(enclosing, repository.baseBranch);
  const withHolds =
    holdLabels !== undefined
      ? { holdLabels, holdLabelsObservedAtMs: observedAtMs }
      : {};
  if (holdLabels !== undefined) rememberHoldLabels(holdLabels, observedAtMs);
  if (base.ok) onBase?.({ ...base.value, ...withHolds });
  const nodes = nodesOf(enclosing.issues);
  const next = nextCursor(enclosing.issues);
  onPriorities?.(prioritiesFile(enclosing, errors));
  const failed = new Set(errors.map(failedListedPriority));
  const rank = issuePriority(
    errors.some(priorityPolicyError) ? null : enclosing.priorityPolicy,
  );
  const issues = nodes?.flatMap((node, index) =>
    listedIssue(node, rank, failed.has(index)),
  );
  // A missing issue can look closed, but a missing priority leaves it visible.
  return issues &&
    issues.length === nodes?.length &&
    next !== undefined &&
    errors.every(
      (error) =>
        priorityPolicyError(error) ||
        prioritiesRecordError(error) ||
        failedListedPriority(error) !== undefined,
    )
    ? ok({ issues, next, ...withHolds })
    : unread("incomplete-read");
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
  const holdCache = createHoldLabelCache();
  const permissions = createReviewPermissionCache(governed.clock.wallMs);
  const open = (
    repository: GithubRepository,
    signal?: AbortSignal,
    origin?: Parameters<typeof startRead>[3],
    priority = false,
    delivery = false,
  ) => ({
    forgeId,
    repository,
    pages: startRead(
      {
        ...options,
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
    isTakenOver: (number: number) =>
      isTakenOver(repository.repositoryId, number),
    comparisons,
    permissions,
  });

  const lastBase = new Map<string, ManagedBase>();
  const baseKey = ({ repositoryId, baseBranch }: GithubRepository) =>
    `${repositoryId}:${baseBranch ?? ""}`;
  const rememberBase = (repository: GithubRepository, value: ManagedBase) => {
    lastBase.set(baseKey(repository), value);
  };
  const lastPriorities = new Map<string, PrioritiesFile>();
  const rememberPriorities =
    (repository: GithubRepository) => (file: PrioritiesFile | undefined) => {
      if (file) lastPriorities.set(baseKey(repository), file);
    };

  return {
    async followupThreads(repositoryId, number, mergeSha, signal) {
      const repository = byId.get(repositoryId);
      if (!repository) return undefined;
      const answer = await seek(
        open(repository, signal),
        {
          operation: "JigFollowupThreads",
          query: FOLLOWUP_THREADS_QUERY,
          variables: { number },
        },
        { field: "pullRequest", id: "number", value: number },
      );
      return answer.ok && answer.value.kind === "item" && !answer.value.partial
        ? followupThreadsOf(answer.value.item, mergeSha)
        : undefined;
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
    async openIssues(repositoryId, cursor, signal) {
      const repository = byId.get(repositoryId);
      return repository
        ? await listOpenIssues(
            open(repository, signal),
            cursor,
            (base) => rememberBase(repository, base),
            rememberPriorities(repository),
          )
        : unread("outside-scope");
    },
    async base(repository, signal) {
      const answer = await readBase(
        open(repository, signal, undefined, true),
        visible,
        rememberPriorities(repository),
      );
      if (answer.ok) rememberBase(repository, answer.value);
      return answer;
    },
    knownBase: (repository) => lastBase.get(baseKey(repository)),
    knownPriorities: (repository) => lastPriorities.get(baseKey(repository)),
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
