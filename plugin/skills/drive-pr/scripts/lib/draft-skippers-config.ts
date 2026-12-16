/**
 * `review.draft_skipping_reviewers`, read from the base branch's policy (or,
 * for a drive that cannot read it, from the configuration it runs under,
 * never its pull request's checkout).
 */
import { DecodeError, isDistinctNameList } from "../../../../shared/guards.ts";
import {
  configSource,
  consumerRoot,
  layeredConfig,
} from "../../../../shared/consumer.ts";
import { isMapping, mergeLayers } from "../../../../shared/config-layers.ts";
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  readSnapshotAt,
} from "../../../../shared/autonomy.ts";

const DRAFT_SKIPPERS_FIELD = "review.draft_skipping_reviewers";
const DRAFT_SKIPPERS_LEAF = "draft_skipping_reviewers";

/** The lists the policy branches name, and why one of them could not be read. */
export interface DraftSkippers {
  apps: string[];
  /** Why a policy branch's configuration did not read; `null` when each did. */
  unreadable: string | null;
  /**
   * Whether `apps` answers from a trusted source: a policy branch read, the
   * list last read from one, or a user or environment layer (never the pull
   * request's checkout or an overlay). `false` when the base policy did not
   * read and no trusted layer names the field, so `[]` must not pass for a
   * policy that names nobody.
   */
  trusted: boolean;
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
 * has read one, the user and environment layers of the configuration the
 * drive runs under stand in — never the pull request's checkout, nor an
 * overlay that could point into it — and `trusted` says whether any trusted
 * source answered. A branch that did read still counts, and a malformed list
 * still throws. `pr` is the pull request the drive serves: the whole read is
 * kept for that drive alone, so a failed policy refresh does not lose it and
 * another pull request never answers with it.
 */
export function draftSkippingReviewersFor(
  lastRead: readonly string[] | null,
  pr?: string | number,
): DraftSkippers {
  const read = branchLists(pr);
  if (read.unreadable === null) return read;
  if (lastRead !== null)
    return {
      apps: [...new Set([...read.apps, ...lastRead])],
      unreadable: read.unreadable,
      trusted: true,
    };
  const own = trustedLayersList();
  return {
    apps: [...new Set([...read.apps, ...own.apps])],
    unreadable: read.unreadable,
    trusted: own.named,
  };
}

/** The list the trusted configuration layers name, and whether they name it at all. */
function trustedLayersList(): { apps: string[]; named: boolean } {
  const trusted = layeredConfig().layers.filter(
    (layer) => layer.name !== "repository",
  );
  if (trusted.length === 0) return { apps: [], named: false };
  const named = trusted.some((layer) => {
    const review = layer.values.review;
    return isMapping(review) && Object.hasOwn(review, DRAFT_SKIPPERS_LEAF);
  });
  if (!named) return { apps: [], named: false };
  const values = trusted.reduce<Record<string, unknown>>(
    (merged, layer) => mergeLayers(merged, layer.values),
    {},
  );
  return { apps: listIn(values, "the "), named: true };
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
  const value = (review as Record<string, unknown>)[DRAFT_SKIPPERS_LEAF];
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
      trusted: true,
    };
  const why = snapshot.from === "unreadable" ? snapshot.reason : "no snapshot";
  return {
    apps: [],
    unreadable: `the ${branch} branch's configuration cannot be read (${why})`,
    trusted: false,
  };
}

/** The policy commits the environment names; either may be empty. */
function policyCommits(): { base: string; bound: string } {
  const named = (variable: string) => (process.env[variable] ?? "").trim();
  return {
    base: named(POLICY_BASE_VARIABLE),
    bound: named(POLICY_BOUND_VARIABLE),
  };
}

/**
 * The cache key of a drive's whole branch read: the repository root and the
 * pull request it serves. Keyed by the drive rather than the policy commits
 * so a failed policy refresh, which clears them, does not lose the list the
 * drive read whole before it; another repository or pull request never
 * answers with that list.
 */
function driveKey(pr: string | number | undefined): string | null {
  const target = pr === undefined ? "" : String(pr).trim();
  if (target === "") return null;
  return JSON.stringify([consumerRoot(process.cwd(), process.env), target]);
}

/** A process drives one pull request; the bound admits a few beside it. */
const LAST_WHOLE_READ_MAX = 16;

/**
 * The lists last read whole for a drive in this process, keyed by
 * repository root and pull request: what a reader with no driver context of
 * its own — the status gate's summary reader — answers an unreadable base
 * with, before the user and environment layers. Bounded, so a long-lived
 * process serving many pull requests keeps a fixed amount.
 */
const lastWholeRead = new Map<string, string[]>();

/** The list last read whole for drive `pr` in this repository, or `null`. */
export function lastReadDraftSkippingReviewers(
  pr?: string | number,
): string[] | null {
  const key = driveKey(pr);
  return key === null ? null : (lastWholeRead.get(key) ?? null);
}

function rememberWholeRead(
  pr: string | number | undefined,
  apps: string[],
): void {
  const key = driveKey(pr);
  if (key === null) return;
  lastWholeRead.delete(key);
  if (lastWholeRead.size >= LAST_WHOLE_READ_MAX) {
    const oldest = lastWholeRead.keys().next().value;
    if (oldest !== undefined) lastWholeRead.delete(oldest);
  }
  lastWholeRead.set(key, apps);
}

function branchLists(pr?: string | number): DraftSkippers {
  const commits = policyCommits();
  const base = listAt(commits.base, POLICY_BASE_VARIABLE, "base");
  if (commits.bound === "") {
    if (base.unreadable === null) rememberWholeRead(pr, base.apps);
    return base;
  }
  const bound = listAt(commits.bound, POLICY_BOUND_VARIABLE, "integration");
  const merged: DraftSkippers = {
    apps: [...new Set([...bound.apps, ...base.apps])],
    unreadable: base.unreadable ?? bound.unreadable,
    trusted: base.unreadable === null || bound.unreadable === null,
  };
  if (merged.unreadable === null) rememberWholeRead(pr, merged.apps);
  return merged;
}
