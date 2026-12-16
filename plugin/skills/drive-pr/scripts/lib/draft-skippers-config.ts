/**
 * `review.draft_skipping_reviewers`, read from the base branch's policy (or,
 * for a drive that cannot read it, from the configuration it runs under).
 */
import { DecodeError, isDistinctNameList } from "../../../../shared/guards.ts";
import {
  configSource,
  consumerRoot,
  readConfig,
} from "../../../../shared/consumer.ts";
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  readSnapshotAt,
} from "../../../../shared/autonomy.ts";

const DRAFT_SKIPPERS_FIELD = "review.draft_skipping_reviewers";

/** The lists the policy branches name, and why one of them could not be read. */
export interface DraftSkippers {
  apps: string[];
  /** Why a policy branch's configuration did not read; `null` when each did. */
  unreadable: string | null;
}

/**
 * `review.draft_skipping_reviewers`: the GitHub Apps whose reviewers skip
 * draft pull requests and must have run on a head after it was marked Ready
 * before the merge-ready announcement vouches for it; `[]` when not set.
 * The list is the base branch's, in a driver pass and in the standalone
 * announcement alike (both name the commit in `$DRIVE_PR_POLICY_BASE`), never
 * the pull request's own file nor a user, environment or overlay layer, so
 * the change being certified cannot empty its own gate. A stacked layer's
 * list adds to the integration branch's (`$DRIVE_PR_POLICY_BOUND`), never
 * removes from it. A base whose policy cannot be read, or whose `review`
 * section is not a mapping, throws.
 */
export function draftSkippingReviewers(): string[] {
  const read = branchLists();
  return read.unreadable === null ? read.apps : refuse(read.unreadable);
}

/**
 * The reviewers a converged drive waits for: the same list, except that a
 * branch that did not read is answered by what is known instead, and said in
 * `unreadable`. `lastRead` is the list this drive last read whole; before it
 * has read one, the configuration it runs under stands in. A branch that did
 * read still counts, and a malformed list still throws.
 */
export function draftSkippingReviewersFor(
  lastRead: readonly string[] | null,
): DraftSkippers {
  const read = branchLists();
  if (read.unreadable === null) return read;
  const known = lastRead ?? listIn(readConfig(), "the ");
  return {
    apps: [...new Set([...read.apps, ...known])],
    unreadable: read.unreadable,
  };
}

function refuse(message: string): never {
  throw new DecodeError(
    configSource(DRAFT_SKIPPERS_FIELD),
    `$.${DRAFT_SKIPPERS_FIELD}`,
    message,
  );
}

/** The list inside configuration `values`, validated; `where` words a refusal. */
function listIn(values: Record<string, unknown>, where: string): string[] {
  const review = values.review;
  if (review === undefined || review === null) return [];
  if (typeof review !== "object" || Array.isArray(review))
    return refuse(`${where}review section must be a mapping`);
  const value = (review as Record<string, unknown>).draft_skipping_reviewers;
  if (value === undefined || value === null) return [];
  if (!isDistinctNameList(value))
    return refuse("must be a list of distinct GitHub App slugs");
  return value;
}

/** The list at the commit `variable` names, or why its configuration did not read. */
function listAt(
  commit: string,
  variable: string,
  branch: "base" | "integration",
): DraftSkippers {
  const snapshot = readSnapshotAt(
    commit,
    variable,
    branch,
    process.env,
    consumerRoot(process.cwd(), process.env),
  );
  if (snapshot.from === "base")
    return {
      apps: listIn(snapshot.values, `the ${branch} branch's `),
      unreadable: null,
    };
  const why = snapshot.from === "unreadable" ? snapshot.reason : "no snapshot";
  return {
    apps: [],
    unreadable: `the ${branch} branch's configuration cannot be read (${why})`,
  };
}

function branchLists(): DraftSkippers {
  const named = (variable: string) => (process.env[variable] ?? "").trim();
  const base = listAt(
    named(POLICY_BASE_VARIABLE),
    POLICY_BASE_VARIABLE,
    "base",
  );
  const boundCommit = named(POLICY_BOUND_VARIABLE);
  if (boundCommit === "") return base;
  const bound = listAt(boundCommit, POLICY_BOUND_VARIABLE, "integration");
  return {
    apps: [...new Set([...bound.apps, ...base.apps])],
    unreadable: base.unreadable ?? bound.unreadable,
  };
}
