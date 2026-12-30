import { managedReviewerPolicy } from "./github-readiness.ts";
// Scope: validate the base branch, tip and hold-label policy returned by GitHub.
import { isTestPostgres, type TestPostgres } from "@jig/protocol/contract";
import {
  DEFAULT_HOLD_LABELS,
  parseHoldLabels,
} from "@jig/protocol/hold-labels";
import {
  githubCloseLabelsFrom,
  githubParkingFrom,
} from "../../../../plugin/shared/tracker/github/parking.ts";
import { parseTrackerLabels } from "../../../../plugin/shared/tracker-labels.ts";
import { type ListedValues, listedValuesOf } from "../core/listed-values.ts";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import {
  type KeepPriorities,
  prioritiesRef,
} from "./github-priorities-record.ts";
import type {
  GithubRepository,
  ManagedBase,
  PickupMarks,
  RepositoryPolicy,
} from "./github-reader-types.ts";
import { ISSUE_POLICY_PATH, priorityPolicyError } from "./github-priority.ts";
import { BASE_QUERY } from "./github-queries.ts";
import {
  providerPolicyOf,
  UNREAD_PROVIDER_POLICY,
} from "./github-provider-policy.ts";
import { answerErrors, missing } from "./graphql.ts";
import {
  type PageReader,
  type ReadOutcome,
  type SourceAnswer,
  unread,
} from "./read.ts";
import { type Json, stableId, text } from "./values.ts";

/** The expected repository in an answer. A missing one, another repository
 * under the same name, or the same repository under another owner (it was
 * transferred) means the expected one is not visible. */
export function visibleRepository(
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

/** The ref configured for pickup, or the default branch reported by GitHub. */
export const managedBaseOf = (repository: GithubRepository, answer: Json) =>
  repository.baseBranch ?? text(object(answer.defaultBranchRef)?.name, 255);

/** Git object expression for `.config/jig.yaml` on the repository's base branch. */
export const issuePolicyRef = ({ baseBranch }: GithubRepository) =>
  `${baseBranch === undefined ? "HEAD" : `refs/heads/${baseBranch}`}:.config/jig.yaml`;

/** Use defaults only for a policy GitHub confirms does not exist. */
export function issuePolicyBlob(
  enclosing: Json,
  errors: ReturnType<typeof answerErrors>,
) {
  const failures = errors.filter(priorityPolicyError);
  if (failures.some((error) => !missing(error, ISSUE_POLICY_PATH)))
    return undefined;
  return failures.length ? null : enclosing.priorityPolicy;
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

/** Hold labels parsed from a GraphQL `.config/jig.yaml` blob. Missing file
 * uses `DEFAULT_HOLD_LABELS`; truncated or malformed YAML returns `null` so
 * callers fail closed until a valid policy is read. */
function policyHoldLabels(value: unknown): readonly string[] | null {
  if (value === null || value === undefined) return DEFAULT_HOLD_LABELS;
  const blob = object(value);
  if (blob?.isTruncated !== false || typeof blob.text !== "string") return null;
  return parseHoldLabels(blob.text) ?? null;
}

/** Hold labels from a GraphQL `repository` answer, allowing a NOT_FOUND error
 * when `.config/jig.yaml` does not exist on the branch. Returns `null` when the
 * policy blob is invalid, truncated, or unreadable, and `undefined` when not queried. */
export function locateHoldLabels(
  enclosing: Json,
  errors: readonly ReturnType<typeof answerErrors>[number][],
  enabled = true,
): readonly string[] | null | undefined {
  if (!enabled) return undefined;
  const policyErrors = errors.filter(priorityPolicyError);
  if (policyErrors.length > 0)
    return policyErrors.every((error) => missing(error, ISSUE_POLICY_PATH))
      ? policyHoldLabels(null)
      : null;
  return policyHoldLabels(enclosing.priorityPolicy);
}

function locatePolicyDocument(
  found: Json,
): { readonly ok: true; readonly doc: unknown } | { readonly ok: false } {
  const policy = found.priorityPolicy;
  if (policy === null || policy === undefined) return { ok: true, doc: null };
  const blob = object(policy);
  if (blob?.isTruncated !== false || typeof blob.text !== "string")
    return { ok: false };
  return { ok: true, doc: Bun.YAML.parse(blob.text) };
}

/** Undefined is no service. Null is a declaration that cannot be honored. */
function testPostgresFrom(doc: unknown): TestPostgres | undefined | null {
  const setting = object(object(doc)?.dispatch)?.test_postgres;
  if (setting === undefined) return undefined;
  const config = object(setting);
  if (
    !config ||
    Object.keys(config).some((key) => key !== "major" && key !== "url_env")
  )
    return null;
  const requested = { major: config.major, urlEnv: config.url_env };
  return isTestPostgres(requested) ? requested : null;
}

export function baseAt(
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

const INVALID_POLICY = unread(
  "invalid-reply",
  null,
  "The repository's .config/jig.yaml hold labels are invalid.",
);

const listedIn = (policy: ReturnType<typeof locatePolicyDocument>) =>
  policy.ok ? listedValuesOf(policy.doc) : undefined;

/** Validate a `JigBase` response, distinguishing unreadable/invalid hold policy
 * so callers fail closed and record the invalid-policy state. */
function validateBaseAnswer(
  found: Json | undefined,
  configured: string | undefined,
  errors: readonly ReturnType<typeof answerErrors>[number][],
):
  | {
      readonly ok: true;
      readonly base: ManagedBase;
      readonly holdLabels: readonly string[];
      readonly listed: ListedValues | undefined;
    }
  | {
      readonly ok: false;
      readonly invalidPolicy: boolean;
      readonly failure: Extract<ReadOutcome<ManagedBase>, { ok: false }>;
    } {
  if (!found)
    return { ok: false, invalidPolicy: false, failure: unread("not-visible") };
  if (
    errors.some(
      (error) =>
        priorityPolicyError(error) && !missing(error, ISSUE_POLICY_PATH),
    )
  )
    return {
      ok: false,
      invalidPolicy: true,
      failure: unread("invalid-reply", null, UNREAD_PROVIDER_POLICY),
    };
  if (errors.some((error) => !missing(error, ISSUE_POLICY_PATH)))
    return { ok: false, invalidPolicy: false, failure: unread("not-visible") };
  const base = baseAt(found, configured);
  if (!base.ok) return { ok: false, invalidPolicy: false, failure: base };
  const providerPolicy = providerPolicyOf(
    errors.some((error) => missing(error, ISSUE_POLICY_PATH))
      ? null
      : found.priorityPolicy,
  );
  if (!providerPolicy.ok)
    return {
      ok: false,
      invalidPolicy: !locateHoldLabels(found, errors),
      failure: unread("invalid-reply", null, providerPolicy.reason),
    };
  const holdLabels = locateHoldLabels(found, errors);
  if (!holdLabels)
    return { ok: false, invalidPolicy: true, failure: INVALID_POLICY };
  const policyDoc = locatePolicyDocument(found);
  const testPostgres = testPostgresFrom(
    policyDoc.ok ? policyDoc.doc : undefined,
  );
  if (testPostgres === null)
    return {
      ok: false,
      invalidPolicy: false,
      failure: unread(
        "invalid-reply",
        null,
        "dispatch.test_postgres must give a PostgreSQL major and distinct database URL variable names in url_env.",
      ),
    };
  const fields = policyFields(policyDoc, holdLabels);
  if (typeof fields === "string")
    return {
      ok: false,
      invalidPolicy: false,
      failure: unread("invalid-reply", null, fields),
    };
  return {
    ok: true,
    base: {
      ...base.value,
      allowedProviders: providerPolicy.providers,
      ...(testPostgres ? { testPostgres } : {}),
      ...fields,
    },
    holdLabels,
    listed: listedIn(policyDoc),
  };
}

/** What the managed branch's policy document grants beside its hold labels,
 * or why it cannot be honored. */
function policyFields(
  policyDoc: ReturnType<typeof locatePolicyDocument>,
  holdLabels: readonly string[],
) {
  if (!policyDoc.ok) return reviewerPolicyField(undefined);
  const { doc } = policyDoc;
  const pickupMarks = pickupMarksFrom(doc);
  if (typeof pickupMarks === "string") return pickupMarks;
  const githubParking = githubParkingFrom(doc);
  const githubCloseLabels = githubCloseLabelsFrom(doc, holdLabels);
  return {
    ...reviewerPolicyField(doc),
    ...(githubParking ? { githubParking } : {}),
    ...(githubCloseLabels ? { githubCloseLabels } : {}),
    pickupMarks,
  };
}

/** The label roles that keep an issue from a pickup, or why they cannot be
 * read: an unread role could leave an epic or a person's issue offered. */
function pickupMarksFrom(doc: unknown): PickupMarks | string {
  try {
    const { epic, epicTypes, hitl, manualOps } = parseTrackerLabels(
      object(doc) ?? {},
    );
    return { epic, epicTypes, hitl, manualOps };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return `The repository's .config/jig.yaml issue_tracker.labels is invalid: ${error.message.slice(0, 200)}`;
  }
}

function reviewerPolicyField(doc: unknown) {
  const reviewerPolicy = managedReviewerPolicy(doc);
  return reviewerPolicy === undefined ? {} : { reviewerPolicy };
}

/** Fenced in-memory cache of repository hold labels, keyed by repository ID.
 * Observations older than the stored read-start time are ignored. */
export function createHoldLabelCache() {
  const entries = new Map<
    string,
    {
      readonly holdLabels: readonly string[] | null;
      readonly observedAtMs: number;
    }
  >();
  return {
    remember(
      repositoryId: string,
      holdLabels: readonly string[] | null,
      observedAtMs: number,
    ) {
      const prior = entries.get(repositoryId);
      if (prior && observedAtMs < prior.observedAtMs) return;
      entries.set(repositoryId, { holdLabels, observedAtMs });
    },
    get: (repositoryId: string) => entries.get(repositoryId)?.holdLabels,
    observedAtMs: (repositoryId: string) =>
      entries.get(repositoryId)?.observedAtMs,
  };
}

/** Read a repository's managed base branch, its `.config/jig.yaml` hold policy
 * and its priorities record. */
export async function readBase(
  {
    pages,
    repository,
    rememberHoldLabels,
    keepPriorities,
    rememberPolicy,
  }: {
    readonly pages: PageReader;
    readonly repository: GithubRepository;
    readonly rememberHoldLabels: (
      labels: readonly string[] | null,
      observedAtMs: number,
    ) => void;
    readonly keepPriorities: KeepPriorities;
    readonly rememberPolicy?: (
      policy: RepositoryPolicy,
      observedAtMs: number,
    ) => void;
  },
  visible: (
    answer: SourceAnswer,
    repository: GithubRepository,
  ) => Json | undefined,
): Promise<ReadOutcome<ManagedBase>> {
  const configured = repository.baseBranch;
  const invalid =
    configured === undefined ? undefined : baseProblem(configured);
  if (invalid) return unread("invalid-reply", null, invalid);
  const answer = await pages.page({
    operation: "JigBase",
    query: BASE_QUERY,
    variables: {
      owner: repository.owner,
      name: repository.name,
      ref: `refs/heads/${configured ?? "HEAD"}`,
      policy: issuePolicyRef(repository),
      priorities: prioritiesRef(configured),
    },
  });
  if (!answer.ok) return answer;
  const found = visible(answer.value, repository);
  const errors = answerErrors(answer.value);
  const checked = validateBaseAnswer(
    found,
    configured,
    found ? keepPriorities(found, errors, pages) : errors,
  );
  if (!checked.ok) {
    if (checked.invalidPolicy) rememberHoldLabels(null, pages.startedAtMs);
    return checked.failure;
  }
  rememberHoldLabels(checked.holdLabels, pages.startedAtMs);
  const { listed } = checked;
  const { pickupMarks } = checked.base;
  if (listed && pickupMarks)
    rememberPolicy?.({ pickupMarks, listed }, pages.startedAtMs);
  const base = {
    ...checked.base,
    holdLabels: checked.holdLabels,
    holdLabelsObservedAtMs: pages.startedAtMs,
  };
  return ok(base);
}
