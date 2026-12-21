// Scope: the trusted GitHub reader (OP-SRC-03): pull requests, issues and the
// checks of a commit, each bound to the repository's stable ID.
import { hubOfPull } from "@jig/protocol/hub-mark";
import {
  changedFiles,
  COMPARE_OPERATION,
  comparisonTree,
  exceptionCandidates,
  regularPaths,
  TREE_OPERATION,
} from "./github-changed-files.ts";
import { ok } from "../core/outcome.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import type { PullReadinessFacts } from "../core/pull-readiness.ts";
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
  SourceTarget,
} from "../storage/source-model.ts";
import {
  commitFacts,
  type GithubContext,
  issueFacts,
  issueLabels,
  pullFacts,
} from "./github-facts.ts";
import { issuePriority } from "./github-priority.ts";
import {
  BASE_QUERY,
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
  reviewPoints,
} from "./github-readiness.ts";
import {
  answerErrors,
  below,
  members,
  missing,
  nextCursor,
  withoutFailed,
} from "./graphql.ts";
import {
  type GovernedSource,
  type InventoryAnswer,
  type PageReader,
  type PageRequest,
  type ReadOutcome,
  type SourceAnswer,
  type SourcePage,
  type SourceReader,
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
import {
  commitSha,
  instantMs,
  itemNumber,
  type Json,
  stableId,
} from "./values.ts";

/** One repository this reader may ask about. Its IDs decide; its name only
 * addresses the query and may go out of date. */
export interface GithubRepository {
  readonly repositoryId: string;
  readonly ownerId: string;
  readonly owner: string;
  readonly name: string;
  readonly baseBranch?: string;
}

export interface GithubReaderOptions extends GovernedSource {
  readonly forgeId: string;
  readonly repositories: readonly GithubRepository[];
  readonly comparisonFiles?: boolean;
  readonly tracksReadiness?: (repo: string, number: number) => boolean;
  /** A pull request that carries the mark of a Hub, this one or another. */
  readonly onHubMark?: (mark: HubMark) => Promise<void>;
}

export interface HubMark {
  readonly subject: SourceSubject;
  readonly instanceId: string;
  readonly openedAtMs: number;
}

/** The most pages one item may take before its read counts as incomplete. */
const MAX_PAGES = 20;

type Found = {
  readonly kind: "item";
  readonly item: Json;
  readonly repo: string;
  readonly partial: boolean;
  readonly policy: unknown;
  readonly priority: number | null | undefined;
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

/** The nodes of one page, or undefined when the answer does not hold them. */
function nodesOf(connection: unknown): readonly unknown[] | undefined {
  const nodes = object(connection)?.nodes;
  return Array.isArray(nodes) ? nodes : undefined;
}

type ChangedFiles = NonNullable<PullReadinessFacts["changedFiles"]>;

/** One read in progress: its pages, and the repository it asks about. */
interface Session {
  readonly forgeId: string;
  readonly repository: GithubRepository;
  readonly pages: PageReader;
  readonly comparisonFiles: boolean;
  readonly markOf: (pull: Json) => Promise<void>;
  readonly comparisons: Map<string, ChangedFiles>;
}

const address = ({ owner, name }: GithubRepository) => ({ owner, name });
const issuePolicyRef = ({ baseBranch }: GithubRepository) =>
  `${baseBranch === undefined ? "HEAD" : `refs/heads/${baseBranch}`}:.config/jig.yaml`;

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

/** One list gathered over the pages of a read. */
class Gathered {
  readonly nodes: unknown[] = [];
  cursor: string | null = null;
  done = false;
  readonly #seen = new Set<string | null>();

  /** Take the list's part of one page. False when the page does not hold its
   * nodes, does not say whether the list goes on, or names a page that was
   * already asked for. A finished list ignores later pages. */
  add(connection: unknown): boolean {
    if (this.done) return true;
    const nodes = nodesOf(connection);
    const next = nextCursor(connection);
    if (!nodes || next === undefined || this.#seen.has(next)) return false;
    this.#seen.add(next);
    this.nodes.push(...nodes);
    this.done = next === null;
    this.cursor = next ?? this.cursor;
    return true;
  }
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

/** Keep a bounded set of verified comparisons between immutable commits. */
function rememberComparison(
  comparisons: Session["comparisons"],
  key: string,
  inventory: ChangedFiles,
) {
  comparisons.delete(key);
  if (comparisons.size >= 500) {
    const oldest = comparisons.keys().next();
    if (!oldest.done) comparisons.delete(oldest.value);
  }
  comparisons.set(key, inventory);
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
    return reply.ok ? comparisonTree(reply.value.data, head) : undefined;
  }
  const before = await treeAt(baseTree);
  const after = before ? await treeAt(headTree) : undefined;
  // A temporary gap withholds merge admission and preserves standing wishes.
  return before && after
    ? { ...inventory, regularPaths: regularPaths(candidates, before, after) }
    : null;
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
  managed: boolean,
) {
  await session.markOf(found.item);
  const answer = read.finish(session, found);
  return managed && session.comparisonFiles
    ? withChangedFiles(session, number, found, answer)
    : answer;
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
    if (read.done) return finishPull(session, number, found, read, managed);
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
  const { item, priority } = located.value;
  const facts = issueFacts(item, factContext(session, located.value), priority);
  return facts ? ok(facts) : unread("invalid-reply");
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
  tracksReadiness: GithubReaderOptions["tracksReadiness"],
): Promise<ReadOutcome<TargetAnswer>> {
  switch (parsed.kind) {
    case "pull":
      return await readPull(
        session,
        parsed.prNumber,
        tracksReadiness?.(
          `${session.repository.owner}/${session.repository.name}`,
          parsed.prNumber,
        ) ?? false,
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

/** One page of the open issues of a repository, newest change first. */
export interface ListedIssues {
  readonly issues: readonly {
    readonly itemId: string;
    readonly updatedAtMs: number;
    /** All its labels, or null when the source did not list them all. */
    readonly labels: readonly string[] | null;
    readonly priority?: number | null;
  }[];
  readonly next: string | null;
}

export interface ManagedBase {
  readonly baseBranch: string;
  readonly baseSha: string;
}

export interface GithubReader extends SourceReader {
  readPulls(
    repositoryId: string,
    targets: readonly SourceTarget[],
    signal?: AbortSignal,
  ): Promise<readonly ReadOutcome<TargetAnswer>[]>;
  openIssues(
    repositoryId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<ReadOutcome<ListedIssues>>;
  /** The name and tip of the managed or default branch. */
  base(
    repository: GithubRepository,
    signal?: AbortSignal,
  ): Promise<ReadOutcome<ManagedBase>>;
  /** The last verified managed or default branch observed for `repository`. */
  knownBase?(repository: GithubRepository): ManagedBase | undefined;
}

type GraphqlError = ReturnType<typeof answerErrors>[number];

const priorityPolicyError = ({ path }: GraphqlError) =>
  path[0] === "repository" && path[1] === "priorityPolicy";

function issuePriorityError(error: GraphqlError) {
  const [root, key, field] = error.path;
  return (
    priorityPolicyError(error) ||
    (root === "repository" && key === "issue" && field === "issueFieldValues")
  );
}

function readIssuePriority(
  repository: Json,
  issue: Json,
  errors: readonly GraphqlError[],
) {
  const rank = issuePriority(
    errors.some(priorityPolicyError) ? null : repository.priorityPolicy,
  );
  return errors.some(({ path }) => path[1] === "issue") ? null : rank(issue);
}

function failedListedPriority({ path }: GraphqlError) {
  const [root, key, field, index, listField] = path;
  return root === "repository" &&
    key === "issues" &&
    field === "nodes" &&
    typeof index === "number" &&
    listField === "issueFieldValues"
    ? index
    : undefined;
}

function listedIssue(
  node: unknown,
  rank: ReturnType<typeof issuePriority>,
  denied: boolean,
) {
  const issue = object(node);
  const number = itemNumber(issue?.number);
  const updatedAtMs = instantMs(issue?.updatedAt);
  if (!issue || number === undefined || updatedAtMs === undefined) return [];
  const priority = denied ? null : rank(issue);
  return [
    {
      itemId: String(number),
      updatedAtMs,
      labels: issueLabels(issue) ?? null,
      ...(priority === undefined ? {} : { priority }),
    },
  ];
}

async function listOpenIssues(
  { pages, repository }: Session,
  cursor: string | null,
  onBase?: (base: ManagedBase) => void,
): Promise<ReadOutcome<ListedIssues>> {
  const answer = await pages.page({
    operation: "JigOpenIssues",
    query: OPEN_ISSUES_QUERY,
    variables: {
      ...address(repository),
      cursor,
      policy: issuePolicyRef(repository),
      ref: `refs/heads/${repository.baseBranch ?? "HEAD"}`,
    },
  });
  if (!answer.ok) return answer;
  const enclosing = visible(answer.value, repository);
  if (!enclosing) return unread("not-visible");
  const base = baseAt(enclosing, repository.baseBranch);
  if (base.ok) onBase?.(base.value);
  const nodes = nodesOf(enclosing.issues);
  const next = nextCursor(enclosing.issues);
  const errors = answerErrors(answer.value);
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
        priorityPolicyError(error) || failedListedPriority(error) !== undefined,
    )
    ? ok({ issues, next })
    : unread("incomplete-read");
}

const SHA = /^[a-f0-9]{40}$/;

/** An integration branch cannot be a branch the publisher may write. */
function baseProblem(branch: string): string | undefined {
  if (
    !branch ||
    branch.length > 255 ||
    branch.startsWith("-") ||
    branch === "HEAD" ||
    branch.includes("..") ||
    branch.includes("@{") ||
    /[\s~^:?*[\\\p{Cc}]/u.test(branch) ||
    branch.endsWith(".") ||
    branch
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    return "The managed base has an invalid branch name.";
  if (branch === "jig" || branch.startsWith("jig/issue-"))
    return "The managed base is reserved for managed work.";
  return undefined;
}

async function readBase({
  pages,
  repository,
}: Session): Promise<ReadOutcome<ManagedBase>> {
  const configured = repository.baseBranch;
  const invalid =
    configured === undefined ? undefined : baseProblem(configured);
  if (invalid) return unread("invalid-reply", null, invalid);
  const variables = {
    ...address(repository),
    ref: `refs/heads/${configured ?? "HEAD"}`,
  };
  const answer = await pages.page({
    operation: "JigBase",
    query: BASE_QUERY,
    variables,
  });
  if (!answer.ok) return answer;
  const found = visible(answer.value, repository);
  if (!found || answerErrors(answer.value).length) return unread("not-visible");
  return baseAt(found, configured);
}

function baseAt(
  found: Json,
  configured: string | undefined,
): ReadOutcome<ManagedBase> {
  const defaultRef = object(found.defaultBranchRef);
  const branch = configured ?? defaultRef?.name;
  if (typeof branch !== "string") return unread("invalid-reply");
  const problem = baseProblem(branch);
  if (problem) return unread("invalid-reply", null, problem);
  if (configured !== undefined && found.ref === null)
    return unread(
      "not-visible",
      null,
      `The managed base branch ${branch.length > 120 ? `${branch.slice(0, 120)}…` : branch} does not exist.`,
    );
  const ref = configured === undefined ? defaultRef : object(found.ref);
  const sha = object(ref?.target)?.oid;
  return typeof sha === "string" && SHA.test(sha)
    ? ok({ baseBranch: branch, baseSha: sha })
    : unread("invalid-reply");
}

export function createGithubReader(options: GithubReaderOptions): GithubReader {
  const { forgeId, repositories } = options;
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

  /** Pass on the mark of a pull request from a branch of the repository itself.
   * A fork's branch shows only what a stranger wrote. */
  async function markOf(repository: GithubRepository, pull: Json) {
    const instanceId = hubOfPull(pull.headRefName, pull.body);
    const openedAtMs = instantMs(pull.createdAt);
    if (
      instanceId !== undefined &&
      openedAtMs !== undefined &&
      stableId(object(pull.headRepository)?.databaseId) ===
        repository.repositoryId
    )
      await options.onHubMark?.({
        subject: subject(repository),
        instanceId,
        openedAtMs,
      });
  }

  const comparisons: Session["comparisons"] = new Map();
  const open = (
    repository: GithubRepository,
    signal?: AbortSignal,
    origin?: Parameters<typeof startRead>[3],
  ) => ({
    forgeId,
    repository,
    pages: startRead(options, subject(repository), signal, origin),
    comparisonFiles: options.comparisonFiles === true,
    markOf: (pull: Json) => markOf(repository, pull),
    comparisons,
  });

  const lastBase = new Map<string, ManagedBase>();
  const baseKey = ({ repositoryId, baseBranch }: GithubRepository) =>
    `${repositoryId}:${baseBranch ?? ""}`;
  const rememberBase = (repository: GithubRepository, value: ManagedBase) => {
    lastBase.set(baseKey(repository), value);
  };

  return {
    subjectOf(partition, namespace) {
      const repository = repositoryOf(partition, namespace);
      return repository && subject(repository);
    },
    async read(target, signal) {
      const parsed = parseTarget(target);
      const repository = repositoryOf(
        target.partition,
        targetNamespace(target),
      );
      return parsed && repository
        ? await readTarget(
            open(repository, signal),
            parsed,
            options.tracksReadiness,
          )
        : unread("outside-scope");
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
        ? await listOpenIssues(open(repository, signal), cursor, (base) =>
            rememberBase(repository, base),
          )
        : unread("outside-scope");
    },
    async base(repository, signal) {
      const answer = await readBase(open(repository, signal));
      if (answer.ok) rememberBase(repository, answer.value);
      return answer;
    },
    knownBase: (repository) => lastBase.get(baseKey(repository)),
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
