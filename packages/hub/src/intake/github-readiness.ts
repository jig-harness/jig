// The extra fields of the governed pull read. Head checks, mergeability and
// default-branch policy are selected in the same response as the pull.
import { JSON_SCHEMA, load, YAMLException } from "js-yaml";
import type {
  MergePolicy,
  PullCheck,
  PullReadinessFacts,
} from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import { checkRun, commitStatus } from "./github-facts.ts";
import { members } from "./graphql.ts";
import { commitSha, instantMs, type Json } from "./values.ts";

function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.length > 0)
    ? value
    : undefined;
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
  const hold = ci?.hold_label === undefined ? "ci:hold" : ci.hold_label;
  const reviewerApp = review?.reviewer_app ?? null;
  if (
    !requiredChecks ||
    typeof hold !== "string" ||
    (reviewerApp !== null && typeof reviewerApp !== "string")
  )
    return undefined;
  return { requiredChecks, reviewerApp, holdLabels: ["jig:hold", hold] };
}

function readPolicy(value: unknown): MergePolicy | null {
  if (value === null)
    return {
      revision: null,
      requiredChecks: [],
      reviewerApp: null,
      holdLabels: ["jig:hold", "ci:hold"],
    };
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
    const policy = settings(load(blob.text, { schema: JSON_SCHEMA }) ?? {});
    return policy ? { ...policy, revision } : null;
  } catch (error) {
    if (error instanceof YAMLException) return null;
    throw error;
  }
}

function pullCheck(check: Json): PullCheck | undefined {
  if (check.__typename !== "CheckRun" && check.__typename !== "StatusContext")
    return undefined;
  const run =
    check.__typename === "CheckRun" ? checkRun(check) : commitStatus(check);
  const { runId: id, checkName: name, status } = run;
  if (
    !id ||
    typeof name !== "string" ||
    !name ||
    !status ||
    typeof check.isRequired !== "boolean"
  )
    return undefined;
  const app = object(object(check.checkSuite)?.app)?.slug;
  return {
    id,
    name,
    app: typeof app === "string" ? app : null,
    required: check.isRequired,
    status:
      status === "passed"
        ? "passed"
        : status === "failed" || status === "cancelled"
          ? "failed"
          : "pending",
    startedAtMs:
      instantMs(check.startedAt ?? check.createdAt ?? check.completedAt) ?? 0,
  };
}

export function readReadiness(pull: Json, policy: unknown): PullReadinessFacts {
  const head = object(object(pull.headRef)?.target);
  const rollup = head?.statusCheckRollup;
  const checks = members(object(rollup)?.contexts, pullCheck, 100);
  const mergeable = pull.mergeable;
  return {
    checks: rollup === null ? [] : checks.complete ? checks.values : null,
    policy: readPolicy(policy),
    mergeable:
      mergeable === "MERGEABLE" ||
      mergeable === "CONFLICTING" ||
      mergeable === "UNKNOWN"
        ? mergeable
        : null,
    mergeState:
      typeof pull.mergeStateStatus === "string" ? pull.mergeStateStatus : null,
  };
}

export function comparisonMoved(pull: Json): boolean {
  if (pull.state !== "OPEN") return false;
  return (
    object(object(pull.headRef)?.target)?.oid !== pull.headRefOid ||
    object(object(pull.baseRef)?.target)?.oid !== pull.baseRefOid
  );
}
