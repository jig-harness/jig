import { mergeReadFingerprint } from "@jig/protocol/merge-readiness";
// The extra fields of the governed pull read. Head checks, mergeability and
// base-branch policy are selected in the same response as the pull.
import type {
  MergePolicy,
  PullCheck,
  PullReadinessFacts,
  ReviewPoint,
} from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import { checkRun, commitStatus } from "./github-facts.ts";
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
  holdLabels: ["jig:hold", "ci:hold"],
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
  return new RegExp(source, "i").source;
}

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
  const logins =
    app === null
      ? bots.flatMap((bot: unknown) => {
          const login = text(
            typeof bot === "string" ? bot : object(bot)?.login,
            128,
          );
          return login ? [login.toLowerCase()] : [];
        })
      : [app.toLowerCase()];
  return { mode, stickyMarker, shaMarker, logins, requireBot: app !== null };
}

function holdLabels(
  root: Json,
  ci: Json | undefined,
): readonly string[] | undefined {
  const dispatch = object(root.dispatch);
  const labels = object(dispatch?.labels);
  if (root.dispatch !== undefined && !dispatch) return undefined;
  if (dispatch?.labels !== undefined && !labels) return undefined;
  const enabled = labels?.enabled === undefined ? false : labels.enabled;
  if (typeof enabled !== "boolean") return undefined;
  const prefix =
    labels?.prefix === undefined ? "jig:" : text(labels.prefix, 35);
  const ciHold =
    ci?.hold_label === undefined ? "ci:hold" : text(ci.hold_label, 128);
  if (
    !prefix ||
    prefix !== prefix.trim() ||
    prefix.includes(",") ||
    !ciHold?.trim()
  )
    return undefined;
  const dispatchHold = enabled ? [`${prefix}hold`] : [];
  return [...new Set(["jig:hold", ...dispatchHold, ciHold])];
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

function settings(value: unknown): Omit<MergePolicy, "revision"> | undefined {
  const root = object(value);
  if (!root) return undefined;
  const ci = object(root.ci);
  const review = object(root.review);
  if ((root.ci !== undefined && !ci) || (root.review !== undefined && !review))
    return undefined;
  const requiredChecks =
    ci?.required_checks === undefined ? [] : strings(ci.required_checks);
  const holds = holdLabels(root, ci);
  const app =
    review?.reviewer_app === undefined ? null : text(review.reviewer_app, 128);
  if (!requiredChecks || !holds || app === undefined || app?.trim() === "")
    return undefined;
  const pattern = reviewPattern(app, review?.reviewer_check_pattern);
  if (pattern === undefined) return undefined;
  const witness = pattern === null ? null : reviewWitness(review, app);
  if (witness === undefined) return undefined;
  return {
    ...dashboardMerge(root),
    requiredChecks,
    reviewerApp: app,
    reviewerPattern: pattern,
    reviewWitness: witness,
    holdLabels: holds,
  };
}

function readPolicy(value: unknown): MergePolicy | null {
  if (value === null) return DEFAULT_POLICY;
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
    const policy = settings(Bun.YAML.parse(blob.text));
    return policy ? { ...policy, revision } : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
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
    reviewSkipped:
      check.conclusion === "SKIPPED" ||
      (typeof check.title === "string" &&
        /^(?:ai )?review (?:paused|skipped)\b/i.test(check.title)),
  };
}

function completeThreads(connection: unknown): boolean {
  const threads = wholeList(
    members(connection, (thread) => text(thread.id, 128), 100),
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

export function readReadiness(
  pull: Json,
  policy: unknown,
): Omit<PullReadinessFacts, "points"> {
  const head = object(object(pull.headRef)?.target);
  const rollup = head?.statusCheckRollup;
  const checks = members(object(rollup)?.contexts, pullCheck, 100);
  const mergeable = pull.mergeable;
  const parsedPolicy = readPolicy(policy);
  const mergeSha = commitSha(object(pull.mergeCommit)?.oid);
  const repositoryId = stableId(object(pull.headRepository)?.databaseId);
  const name = text(pull.headRefName, 256);
  return {
    ...(repositoryId && name ? { headBranch: { name, repositoryId } } : {}),
    fingerprint: mergeReadFingerprint(pull),
    threadsComplete: completeThreads(pull.reviewThreads),
    checks: rollup === null ? [] : checks.complete ? checks.values : null,
    policy: parsedPolicy,
    reviewedHead: reviewedHead(pull, parsedPolicy?.reviewWitness ?? null),
    mergeable:
      mergeable === "MERGEABLE" ||
      mergeable === "CONFLICTING" ||
      mergeable === "UNKNOWN"
        ? mergeable
        : null,
    mergeState:
      typeof pull.mergeStateStatus === "string" ? pull.mergeStateStatus : null,
    ...(pull.state === "MERGED" && mergeSha ? { mergeSha } : {}),
  };
}

/** The pull against the tip of its base branch, which a merge would meet.
 * GitHub's `baseRefOid` stays behind when another pull merges first. */
export function againstBaseTip(pull: Json): Json {
  const tip = object(object(pull.baseRef)?.target)?.oid;
  return pull.state === "OPEN" ? { ...pull, baseRefOid: tip } : pull;
}

export function comparisonMoved(pull: Json): boolean {
  if (pull.state !== "OPEN") return false;
  return (
    object(object(pull.headRef)?.target)?.oid !== pull.headRefOid ||
    commitSha(pull.baseRefOid) === undefined
  );
}
