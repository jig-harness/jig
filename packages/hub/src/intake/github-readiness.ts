import { configuredReviewer } from "../core/reviewer-health.ts";
import {
  DEFAULT_HOLD_LABELS,
  holdLabelsFromConfig,
} from "@jig/protocol/hold-labels";
import { mergeReadFingerprint } from "@jig/protocol/merge-readiness";
// The extra fields of the governed pull read. Head checks, mergeability and
// base-branch policy are selected in the same response as the pull.
import {
  type BaseCheck,
  isSameCheck,
  type MergePolicy,
  type PullCheck,
  type PullReadinessFacts,
  type ReviewPoint,
} from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import { checkRun, commitStatus } from "./github-facts.ts";
import { dropped } from "../../../../plugin/shared/dropped.ts";
import { parseSeverityFormats } from "../../../../plugin/shared/review-summary/severity.ts";
import type { ReviewPermission } from "./github-review-permission.ts";
import { reviewedHead, type ReviewWitness } from "./github-review-witness.ts";
import { members, wholeList } from "./graphql.ts";
import { commitSha, instantMs, stableId, text, type Json } from "./values.ts";

function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.length > 0)
    ? value
    : undefined;
}

const DEFAULT_POLICY: MergePolicy = {
  revision: null,
  dashboardMerge: { protectedGlobs: [], checkRequired: true },
  requiredChecks: [],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: DEFAULT_HOLD_LABELS,
};

function reviewPattern(
  app: string | null,
  pattern: unknown,
): string | null | undefined {
  if (app === null && pattern === undefined) return null;
  const configured =
    pattern === undefined
      ? app === "coderabbitai"
        ? "^CodeRabbit$"
        : "^ai[ _-]?review(\\s*\\(.+\\))?$"
      : pattern;
  if (
    typeof configured !== "string" ||
    configured.length > 256 ||
    !configured.startsWith("^") ||
    !configured.endsWith("$")
  )
    return undefined;
  const source = configured.replaceAll("[:space:]", "\\s");
  try {
    return new RegExp(source, "i").source;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const reviewerLogins = (bots: readonly unknown[]) =>
  bots.flatMap((bot) => {
    const login = text(typeof bot === "string" ? bot : object(bot)?.login, 128);
    return login ? [login.toLowerCase()] : [];
  });

function reviewWitness(
  review: Json | undefined,
  app: string | null,
): ReviewWitness | undefined {
  const mode =
    review?.reviewer_evidence === undefined
      ? app === "coderabbitai"
        ? "review_object"
        : "sticky"
      : review.reviewer_evidence;
  const stickyMarker =
    review?.sticky_marker === undefined
      ? "<!-- ai-code-review -->"
      : text(review.sticky_marker, 128);
  const shaMarker =
    review?.reviewed_sha_marker === undefined
      ? "ai-reviewed-sha"
      : text(review.reviewed_sha_marker, 128);
  if (
    (mode !== "sticky" && mode !== "review_object") ||
    !stickyMarker?.trim() ||
    !shaMarker?.trim()
  )
    return undefined;
  const bots = Array.isArray(review?.bots) ? review.bots : [];
  const logins = app === null ? reviewerLogins(bots) : [app.toLowerCase()];
  return { mode, stickyMarker, shaMarker, logins, requireBot: app !== null };
}

/** The labels that ask the earlier dispatcher line to drive a pull request.
 * Only checked settings reach this. */
function driveLabels(root: Json): Pick<MergePolicy, "driveLabels"> {
  const labels = object(object(root.dispatch)?.labels);
  if (labels?.enabled !== true) return {};
  const prefix = labels.prefix === undefined ? "jig:" : String(labels.prefix);
  return { driveLabels: [`${prefix}drive`, `${prefix}rearm`] };
}

function dashboardMerge(root: Json): Pick<MergePolicy, "dashboardMerge"> {
  const pulls = object(root.pull_requests);
  const merge = object(pulls?.merge);
  if (
    (root.pull_requests !== undefined && !pulls) ||
    (pulls?.merge !== undefined && !merge)
  )
    return {};
  const paths =
    merge?.protected_paths === undefined ? [] : strings(merge.protected_paths);
  if (!paths || paths.length > 200) return {};
  return {
    dashboardMerge: {
      protectedGlobs: paths,
      checkRequired: merge?.check !== "none",
      whenReady: merge?.when_ready === true,
    },
  };
}

/** How the repository says its reviewers write a severity, or undefined when
 * that cannot be read. */
function severityFormats(
  review: Json | undefined,
): Pick<MergePolicy, "severityFormats"> | undefined {
  if (review?.severity_formats === undefined) return {};
  try {
    return { severityFormats: parseSeverityFormats(review.severity_formats) };
  } catch (error) {
    dropped(error, "merge settings that cannot be read are no settings");
    return undefined;
  }
}

function reviewerHealthSettings(
  root: Json,
  review: Json | undefined,
):
  | Pick<MergePolicy, "reviewerSilentPulls" | "reviewerReviewsDrafts">
  | undefined {
  const silentPulls = review?.reviewer_silent_pulls;
  if (
    silentPulls !== undefined &&
    (typeof silentPulls !== "number" ||
      !Number.isInteger(silentPulls) ||
      silentPulls < 2 ||
      silentPulls > 100)
  )
    return undefined;
  return {
    ...(silentPulls === undefined ? {} : { reviewerSilentPulls: silentPulls }),
    ...(object(root.drive)?.reviews_drafts === true
      ? { reviewerReviewsDrafts: true }
      : {}),
  };
}

function settings(value: unknown): Omit<MergePolicy, "revision"> | undefined {
  const root = object(value);
  if (!root) return undefined;
  const ci = object(root.ci);
  const review = object(root.review);
  if ((root.ci !== undefined && !ci) || (root.review !== undefined && !review))
    return undefined;
  const requiredChecks =
    ci?.required_checks === undefined ? [] : strings(ci.required_checks);
  const holds = holdLabelsFromConfig(root);
  const app =
    review?.reviewer_app === undefined ? null : text(review.reviewer_app, 128);
  if (!requiredChecks || !holds || app === undefined || app?.trim() === "")
    return undefined;
  const health = reviewerHealthSettings(root, review);
  const formats = severityFormats(review);
  if (!health || !formats) return undefined;
  const pattern = reviewPattern(app, review?.reviewer_check_pattern);
  if (pattern === undefined) return undefined;
  const witness = pattern === null ? null : reviewWitness(review, app);
  if (witness === undefined) return undefined;
  return {
    ...dashboardMerge(root),
    requiredChecks,
    reviewerApp: app,
    reviewerPattern: pattern,
    ...health,
    ...formats,
    reviewWitness: witness,
    holdLabels: holds,
    ...driveLabels(root),
  };
}

/** Reviewer settings already read from the repository's managed base. */
export function managedReviewerPolicy(doc: unknown) {
  const policy = doc === null ? DEFAULT_POLICY : settings(doc);
  return policy
    ? (configuredReviewer({ ...policy, revision: null }) ?? null)
    : undefined;
}

/** The configuration of the managed base, or null when it can't be read. */
function readConfig(value: unknown) {
  const blob = object(value);
  const revision = commitSha(blob?.oid);
  if (
    !revision ||
    blob?.__typename !== "Blob" ||
    blob.isTruncated !== false ||
    typeof blob.text !== "string" ||
    blob.text.length > 256_000
  )
    return null;
  try {
    return { revision, doc: Bun.YAML.parse(blob.text) };
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function readPolicy(value: unknown): MergePolicy | null {
  if (value === null) return DEFAULT_POLICY;
  const config = readConfig(value);
  const policy = config && settings(config.doc);
  return policy ? { ...policy, revision: config.revision } : null;
}

/** The accounts that the repository names as its reviewers, in lower case, or
 * undefined when its configuration or any of them can't be read. */
export function namedReviewers(value: unknown): readonly string[] | undefined {
  if (value === null) return [];
  const root = object(readConfig(value)?.doc);
  const review = root?.review === undefined ? {} : object(root.review);
  if (!root || !review) return undefined;
  const { bots = [] } = review;
  if (!Array.isArray(bots)) return undefined;
  const logins = reviewerLogins(bots);
  return logins.length === bots.length ? logins : undefined;
}

function pullCheck(check: Json): PullCheck | undefined {
  if (check.__typename !== "CheckRun" && check.__typename !== "StatusContext")
    return undefined;
  const run =
    check.__typename === "CheckRun" ? checkRun(check) : commitStatus(check);
  const { runId: id, status } = run;
  const name = text(run.checkName, 256);
  if (!id || !name || !status || typeof check.isRequired !== "boolean")
    return undefined;
  const app = object(object(check.checkSuite)?.app)?.slug;
  const completedAtMs = instantMs(check.completedAt);
  return {
    id,
    kind: check.__typename,
    name,
    app: typeof app === "string" ? app : null,
    required: check.isRequired,
    status:
      status === "passed"
        ? "passed"
        : status === "failed" || status === "cancelled"
          ? "failed"
          : "pending",
    startedAtMs: instantMs(check.startedAt ?? check.createdAt) ?? null,
    ...(completedAtMs === undefined ? {} : { completedAtMs }),
    reviewSkipped:
      check.conclusion === "SKIPPED" ||
      (typeof check.title === "string" &&
        /^(?:ai )?review (?:paused|skipped)\b/i.test(check.title)),
  };
}

function baseCheck(check: Json): BaseCheck | undefined {
  if (check.__typename !== "CheckRun" && check.__typename !== "StatusContext")
    return undefined;
  const { checkName, status } =
    check.__typename === "CheckRun" ? checkRun(check) : commitStatus(check);
  const name = text(checkName, 256);
  if (!name || !status) return undefined;
  const app = object(object(check.checkSuite)?.app)?.slug;
  return {
    kind: check.__typename,
    name,
    app: typeof app === "string" ? app : null,
    status: status === "queued" || status === "running" ? "pending" : status,
    startedAtMs: instantMs(check.startedAt ?? check.createdAt) ?? null,
  };
}

/** Most check runs or review threads a read carries across the pages it reads. */
const MAX_PAGED_NODES = 2_000;

/** Only the checks that failed on the head are compared with the base. */
function baseChecksOf(
  pull: Json,
  checks: PullReadinessFacts["checks"],
): Pick<PullReadinessFacts, "baseChecks"> {
  const failed = checks?.filter(({ status }) => status === "failed") ?? [];
  if (!failed.length) return {};
  const rollup = object(object(pull.baseChecksRef)?.target)?.statusCheckRollup;
  if (rollup === null) return { baseChecks: [] };
  const found = members(object(rollup)?.contexts, baseCheck, MAX_PAGED_NODES);
  return {
    baseChecks: found.complete
      ? found.values.filter((base) =>
          failed.some((check) => isSameCheck(base, check)),
        )
      : null,
  };
}

function completeThreads(connection: unknown): boolean {
  const threads = wholeList(
    members(connection, (thread) => text(thread.id, 128), MAX_PAGED_NODES),
  );
  return (
    !!threads &&
    new Set(threads).size === object(connection)?.totalCount &&
    threads.length === object(connection)?.totalCount
  );
}

const ASSOCIATIONS: readonly unknown[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/** Anybody can comment in a public repository, and may not start work by it.
 * An app can write to a pull request only where the repository installed it. */
const mayAsk = ({ authorAssociation, author }: Json): boolean =>
  ASSOCIATIONS.includes(authorAssociation) ||
  object(author)?.__typename === "Bot";

/** A thread up to the last comment of somebody who may ask: its revision, 0
 * when there is none, or undefined when the answer does not say. */
function askedRevision(comments: Json | undefined): number | undefined {
  const { totalCount, nodes } = comments ?? {};
  if (!Number.isSafeInteger(totalCount) || !Array.isArray(nodes))
    return undefined;
  const last = nodes.findLastIndex((node) => mayAsk(object(node) ?? {}));
  return last === -1 ? 0 : Number(totalCount) - (nodes.length - 1 - last);
}

/** What reviewers ask for at this head, in a fixed order, or null when the
 * answer leaves a part of it out. `threads` are those of every page. */
export function reviewPoints(
  pull: Json,
  threads: readonly unknown[],
): readonly ReviewPoint[] | null {
  const open = threads
    .map(object)
    .filter((thread) => thread?.isResolved !== true)
    .map((thread) => ({
      id: text(thread?.id, 128),
      revision: askedRevision(object(thread?.comments)),
    }))
    .filter(({ revision }) => revision !== 0);
  const reviews = wholeList(
    members(pull.latestOpinionatedReviews, (review) => review, 100),
  );
  if (!reviews) return null;
  // A change request without a text of its own asks for nothing beside its
  // threads. One of an earlier head may be answered already.
  const requests = reviews
    .filter(
      ({ state, body, commit, ...review }) =>
        state === "CHANGES_REQUESTED" &&
        mayAsk(review) &&
        typeof body === "string" &&
        body.trim() !== "" &&
        object(commit)?.oid === pull.headRefOid,
    )
    .map(({ id }) => ({ id: text(id, 128), revision: 1 }));
  const points = [...open, ...requests];
  return points.every(
    (point): point is ReviewPoint =>
      point.id !== undefined &&
      Number.isSafeInteger(point.revision) &&
      Number(point.revision) > 0,
  )
    ? points.sort((one, other) => (one.id < other.id ? -1 : 1))
    : null;
}

type ReviewPermissionEvidence = Pick<
  PullReadinessFacts,
  "reviewPermissionPoints" | "reviewPermissionSkipped"
>;

function permissionCandidate(node: unknown) {
  const thread = object(node);
  const id = text(thread?.id, 128);
  const comments = object(thread?.comments);
  const revision = comments?.totalCount;
  const nodes = comments?.nodes;
  if (
    thread?.isResolved !== false ||
    !id ||
    !Array.isArray(nodes) ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < nodes.length
  )
    return [];
  const newest = object(nodes.at(-1));
  return newest &&
    !mayAsk(newest) &&
    object(newest.author)?.__typename === "User"
    ? [{ id, revision, actor: object(newest.reviewActor) }]
    : [];
}

/** Qualify only the latest comment of each open thread. The original points
 * remain available independently of GitHub's permission answer and its age. */
export async function reviewEvidence(
  threads: readonly unknown[],
  permission: ReviewPermission,
): Promise<ReviewPermissionEvidence> {
  const allowed: NonNullable<
    ReviewPermissionEvidence["reviewPermissionPoints"]
  >[number][] = [];
  let skipped = false;
  const candidates = threads.flatMap(permissionCandidate);
  const start = permission.startAt(candidates.length);
  for (const { id, revision, actor } of [
    ...candidates.slice(start),
    ...candidates.slice(0, start),
  ]) {
    const expiresAtMs = await permission.read(actor);
    if (expiresAtMs === undefined) skipped = true;
    else allowed.push({ id, revision, expiresAtMs });
  }
  return {
    ...(allowed.length ? { reviewPermissionPoints: allowed } : {}),
    ...(skipped ? { reviewPermissionSkipped: true } : {}),
  };
}

/** The fields of a comment that only the Hub asks for. */
const ownFields = new Set([
  "id",
  "createdAt",
  "reviewActor",
  "pullRequestReview",
  "path",
  "line",
  "originalLine",
]);

/** Keep the same fingerprint as publishers that do not request them. */
function fingerprint(pull: Json) {
  const threads = object(pull.reviewThreads);
  if (!Array.isArray(threads?.nodes)) return mergeReadFingerprint(pull);
  const nodes = threads.nodes.map((node: unknown) => {
    const thread = object(node);
    const comments = object(thread?.comments);
    if (!Array.isArray(comments?.nodes)) return node;
    return {
      ...thread,
      comments: {
        ...comments,
        nodes: comments.nodes.map((value: unknown) => {
          const comment = object(value);
          if (!comment) return value;
          return Object.fromEntries(
            Object.entries(comment).filter(([name]) => !ownFields.has(name)),
          );
        }),
      },
    };
  });
  return mergeReadFingerprint({
    ...pull,
    reviewThreads: { ...threads, nodes },
  });
}

export function readReadiness(
  pull: Json,
  policy: unknown,
): Omit<PullReadinessFacts, "points" | keyof ReviewPermissionEvidence> {
  const head = object(object(pull.headRef)?.target);
  const rollup = head?.statusCheckRollup;
  const read = members(object(rollup)?.contexts, pullCheck, MAX_PAGED_NODES);
  const checks = rollup === null ? [] : read.complete ? read.values : null;
  const mergeable = pull.mergeable;
  const parsedPolicy = readPolicy(policy);
  const mergeSha = commitSha(object(pull.mergeCommit)?.oid);
  const repositoryId = stableId(object(pull.headRepository)?.databaseId);
  const name = text(pull.headRefName, 256);
  const earlierComparison =
    mergeable === "UNKNOWN" ? earlierOf(pull) : undefined;
  return {
    ...(repositoryId && name ? { headBranch: { name, repositoryId } } : {}),
    fingerprint: fingerprint(pull),
    threadsComplete: completeThreads(pull.reviewThreads),
    checks,
    ...baseChecksOf(pull, checks),
    policy: parsedPolicy,
    reviewedHead: reviewedHead(pull, parsedPolicy?.reviewWitness ?? null),
    mergeable:
      mergeable === "MERGEABLE" ||
      mergeable === "CONFLICTING" ||
      mergeable === "UNKNOWN"
        ? mergeable
        : null,
    ...(earlierComparison ? { earlierComparison } : {}),
    mergeState:
      typeof pull.mergeStateStatus === "string" ? pull.mergeStateStatus : null,
    ...(pull.state === "MERGED" && mergeSha ? { mergeSha } : {}),
  };
}

/** The part of a page that every page of one read must agree on. The base's
 * checks may go on while the pull stays as it is. */
export function sameAcrossPages({
  threadsComplete: _threadsComplete,
  fingerprint: _fingerprint,
  baseChecks: _baseChecks,
  ...same
}: ReturnType<typeof readReadiness>) {
  return same;
}

export const MERGE_COMPARISON_FIELDS =
  "baseRefOid potentialMergeCommit { parents(first: 2) { nodes { oid } } }";

/** Compare the provider's evidence with the actual ref in the same response.
 * A generated test merge can establish the comparison when baseRefOid lags. */
export function currentMergeComparison(pull: Json): boolean {
  const tip = commitSha(object(object(pull.baseRef)?.target)?.oid);
  if (!tip) return false;
  const parents = object(object(pull.potentialMergeCommit)?.parents)?.nodes;
  if (Array.isArray(parents) && parents.length > 0)
    return (
      object(parents[0])?.oid === tip &&
      object(parents[1])?.oid === pull.headRefOid
    );
  return pull.baseRefOid === tip;
}

const EARLIER = Symbol("earlierComparison");
type Earlier = NonNullable<PullReadinessFacts["earlierComparison"]>;
const earlierOf = (pull: Json) =>
  (pull as { readonly [EARLIER]?: Earlier })[EARLIER];

function comparedBase(pull: Json, head: string): string | undefined {
  if (pull.potentialMergeCommit == null) return commitSha(pull.baseRefOid);
  const parents = object(object(pull.potentialMergeCommit)?.parents)?.nodes;
  return Array.isArray(parents) && object(parents[1])?.oid === head
    ? commitSha(object(parents[0])?.oid)
    : undefined;
}

function earlierMerge(pull: Json): Earlier | undefined {
  const { mergeable } = pull;
  if (mergeable !== "MERGEABLE" && mergeable !== "CONFLICTING") return;
  const tip = commitSha(object(object(pull.baseRef)?.target)?.oid);
  const head = commitSha(pull.headRefOid);
  const headTip = object(object(pull.headRef)?.target)?.oid;
  if (!tip || !head || (headTip !== undefined && headTip !== head)) return;
  const base = comparedBase(pull, head);
  return base && base !== tip ? { mergeable, baseRefOid: base } : undefined;
}

/** The pull against the tip of its base branch, which a merge would meet.
 * GitHub's `baseRefOid` stays behind when another pull merges first. */
export function againstBaseTip(pull: Json): Json {
  const tip = object(object(pull.baseRef)?.target)?.oid;
  if (pull.state !== "OPEN") return pull;
  if (currentMergeComparison(pull)) return { ...pull, baseRefOid: tip };
  const earlier = earlierMerge(pull);
  return {
    ...pull,
    baseRefOid: tip,
    mergeable: "UNKNOWN",
    mergeStateStatus: "UNKNOWN",
    ...(earlier ? { [EARLIER]: earlier } : {}),
  };
}

export function comparisonMoved(pull: Json): boolean {
  if (pull.state !== "OPEN") return false;
  return (
    object(object(pull.headRef)?.target)?.oid !== pull.headRefOid ||
    commitSha(pull.baseRefOid) === undefined
  );
}
