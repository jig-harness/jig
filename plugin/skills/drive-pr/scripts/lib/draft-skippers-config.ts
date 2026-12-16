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
  return draftSkippingReviewersFrom(false).apps;
}

/** A policy snapshot that cannot be read, apart from a list that is malformed. */
class UnreadablePolicyError extends DecodeError {}

const DRAFT_SKIPPERS_FIELD = "review.draft_skipping_reviewers";

function refuseDraftSkippers(message: string): never {
  throw new DecodeError(
    configSource(DRAFT_SKIPPERS_FIELD),
    `$.${DRAFT_SKIPPERS_FIELD}`,
    message,
  );
}

/** The list inside configuration `values`, validated; `where` words a refusal. */
function draftSkippersIn(values: Record<string, unknown>, where: string) {
  const review = values.review;
  if (review === undefined || review === null) return [];
  if (typeof review !== "object" || Array.isArray(review))
    return refuseDraftSkippers(`${where}review section must be a mapping`);
  const value = (review as Record<string, unknown>).draft_skipping_reviewers;
  if (value === undefined || value === null) return [];
  if (!isDistinctNameList(value))
    return refuseDraftSkippers("must be a list of distinct GitHub App slugs");
  return value;
}

function draftSkippersAtSnapshot(
  snapshot: ReturnType<typeof readSnapshotAt>,
  branch: string,
): string[] {
  if (snapshot.from !== "base")
    throw new UnreadablePolicyError(
      configSource(DRAFT_SKIPPERS_FIELD),
      `$.${DRAFT_SKIPPERS_FIELD}`,
      `the ${branch} branch's configuration cannot be read (${
        snapshot.from === "unreadable" ? snapshot.reason : "no snapshot"
      })`,
    );
  return draftSkippersIn(snapshot.values, `the ${branch} branch's `);
}

/**
 * The list `draftSkippingReviewers` reads, and whether it came from the
 * running configuration instead. With `fallBack`, a base branch whose policy
 * cannot be read gives the list in the configuration the drive itself runs
 * under (every layer, the same validation); a malformed list still throws.
 */
export function draftSkippingReviewersFrom(fallBack: boolean): {
  apps: string[];
  fromConfiguration: boolean;
} {
  try {
    const root = consumerRoot(process.cwd(), process.env);
    const base = draftSkippersAtSnapshot(
      readSnapshotAt(
        (process.env[POLICY_BASE_VARIABLE] ?? "").trim(),
        POLICY_BASE_VARIABLE,
        "base",
        process.env,
        root,
      ),
      "base",
    );
    const boundCommit = (process.env[POLICY_BOUND_VARIABLE] ?? "").trim();
    if (boundCommit === "") return { apps: base, fromConfiguration: false };
    const bound = draftSkippersAtSnapshot(
      readSnapshotAt(
        boundCommit,
        POLICY_BOUND_VARIABLE,
        "integration",
        process.env,
        root,
      ),
      "integration",
    );
    return {
      apps: [...new Set([...bound, ...base])],
      fromConfiguration: false,
    };
  } catch (error) {
    if (!fallBack || !(error instanceof UnreadablePolicyError)) throw error;
    return {
      apps: draftSkippersIn(readConfig(), "the "),
      fromConfiguration: true,
    };
  }
}
