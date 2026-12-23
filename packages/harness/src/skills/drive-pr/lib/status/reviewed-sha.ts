/**
 * The reviewed-SHA gate: the reviewer's own stamp of the commit it reviewed
 * (the `ai-reviewed-sha` marker in its sticky comment), judged against the
 * pull request's head. `evaluate.ts` runs it where the reviewer gates apply
 * and turns what it returns into a state.
 *
 * A stamp naming an older commit is the stale-review signature (checks read
 * settled, the review was of the previous push), reported as `STALE_REVIEW`
 * and waited on. One exception: the reviewer's skip notice
 * (`skip-notice.ts`) names the current head as a push it did not review. It
 * will not review that head, so waiting is pointless:
 *
 * - when the pull request's own diff at the head equals its diff at the
 *   stamped commit (a base merge that left the change as it was), the review
 *   of the stamped commit covers the head. It stays the reviewed SHA, its
 *   source is `skip-notice`, and the drive converges on it;
 * - when the diffs differ, the drive stops as `REVIEW_SKIPPED`, naming the
 *   skip, for a person;
 * - when a commit the comparison needs is not in this clone, it is fetched
 *   once; still missing, the evaluation is `INDETERMINATE` and runs again.
 *
 * The pull request's diff at a head is the diff from the head's merge base
 * with the base branch to the head, as the forge shows it. The two are
 * compared with their context lines and every file as text (binary files and
 * files a `.gitattributes` diff driver would hide included), leaving out only
 * the hunks' line numbers and the blob ids, so a base that moved the change
 * down a file does not make it look different, and a merge that moved or
 * edited the change's lines does. Any doubt leaves the head unreviewed.
 */
import { isAbsolute } from "node:path";
import { readSnapshotAt } from "../../../../../../../plugin/shared/autonomy.ts";
import {
  consumerRoot,
  readRemoteName,
} from "../../../../../../../plugin/shared/consumer.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { fetchTimeoutSeconds } from "../../../../../../../plugin/shared/drive/base-drift.ts";
import { resolvePolicyBase } from "../driver/policy-base.ts";
import { reviewerLabel } from "../../../../../../../plugin/shared/drive/overlay.ts";
import {
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
  type RunResult,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import type { StatusReport } from "./evaluate.ts";
import type { SkipNotice } from "./skip-notice.ts";

/**
 * Resolve a reviewer SHA marker to the full object id it names, or `''`.
 *
 * The marker grammar admits 7–40 hex, and "does this marker name the head?"
 * has one correct answer: a full marker is compared as-is, an abbreviated one
 * only after git resolves it to a single full commit — never a prefix
 * comparison, which accepts any commit sharing the head's first N characters
 * (7 hex is 28 bits: a birthday-bound coincidence, not an impossibility). The
 * stranded-check-run bypass and the reviewed-SHA gate both ask, so both call
 * this one helper.
 *
 * Only commits compete for an abbreviated object ID. Ref names and tag
 * peeling are excluded, so the abbreviation must identify a commit directly.
 * `''` covers both "no marker" and "an abbreviation this clone cannot resolve"
 * (a shallow clone, an object never fetched, no git at all) — the two are the same thing
 * to every caller, which must treat `''` as fail-closed rather than as a
 * licence to fall back to a prefix comparison.
 */
export async function resolveMarkerSha(
  marker: string,
  cwd?: string,
): Promise<string> {
  if (marker === "") return "";
  if (marker.length === 40) return marker;
  // Only an object-id abbreviation resolves here: `rev-parse <name>` would
  // prefer a ref of that name (a branch or tag spelled like the hex) over the
  // object, so the prefix is listed as object ids instead.
  if (!/^[0-9a-f]{4,39}$/i.test(marker)) return "";
  const listed = await localGit(
    ["rev-parse", `--disambiguate=${marker.toLowerCase()}`],
    gitCallTimeoutSeconds(),
    cwd,
  );
  if (listed.code !== 0 || listed.bufferExceeded || !listed.stdout.trim())
    return "";
  const ids = listed.stdout.trim().split(/\r?\n/);
  const typed = await localGit(
    ["--no-replace-objects", "cat-file", "--batch-check=%(objecttype)"],
    gitCallTimeoutSeconds(),
    cwd,
    `${ids.join("\n")}\n`,
  );
  if (typed.code !== 0 || typed.bufferExceeded) return "";
  const types = typed.stdout.trim().split(/\r?\n/);
  if (
    types.length !== ids.length ||
    types.some((type) => !/^(blob|tree|tag|commit)$/.test(type))
  )
    return "";
  const commits = ids.filter((_, index) => types[index] === "commit");
  return commits.length === 1 ? (commits[0] ?? "") : "";
}

/**
 * `git` in the driven tree (`DRIVE_PR_WORKTREE`, else the working directory),
 * with an inherited `GIT_DIR`/`GIT_WORK_TREE` scrubbed, as `drive-status.ts`'s
 * other local reads run, so the answer is about the tree being driven.
 */
function localGit(
  args: string[],
  timeoutSec: number = gitCallTimeoutSeconds(),
  cwd?: string,
  stdin?: string,
): Promise<RunResult> {
  const anchor = cwd ?? process.env.DRIVE_PR_WORKTREE;
  return git(args, {
    env: gitIdentityEnv(),
    timeoutSec,
    ...(anchor ? { cwd: anchor } : {}),
    ...(stdin === undefined ? {} : { stdin }),
  });
}

/**
 * Whether a skip notice's head names `apiHead`. An abbreviation Git cannot
 * resolve is unverified evidence, not proof of another commit: it names the
 * head when it is a prefix of it.
 */
async function noticeNamesHead(
  noticeHead: string,
  apiHead: string,
): Promise<boolean> {
  const resolved = await resolveMarkerSha(noticeHead);
  if (resolved !== "") return resolved === apiHead;
  return apiHead.startsWith(noticeHead.toLowerCase());
}

/** What stops the evaluation at this gate; `null` lets it go on. */
export interface ReviewedShaStop {
  state: "STALE_REVIEW" | "REVIEW_SKIPPED" | "INDETERMINATE";
  reason: string;
}

/** The reviewed policy source and commits an unstamped skip was judged against. */
export interface UnstampedSkipPolicyProof {
  branch: string;
  commit: string;
  source: "base" | "integration";
  bound?: string;
  boundBranch?: string;
}

export interface PolicyRecheckStop {
  state: "HEAD_MOVED" | "INDETERMINATE";
  reason: string;
}

/**
 * Judge the stamp (`marker`, resolved to `markerFull`) against
 * `report.apiHead`, setting `reviewedSha` and `reviewedShaSource`.
 *
 * No stamp falls back to the check-run, which was queried BY SHA and
 * therefore always matches: weaker evidence, labelled as such, enough to work
 * a round on and not to converge on (`lacksReviewerStamp` in `evaluate.ts`).
 * A stamp is compared for equality: a full one as written, an abbreviated one
 * only once resolved. One that cannot be resolved here is not a witness to
 * anything, so the gate fails closed: an unverifiable stamp costs a round, an
 * accepted wrong one costs the whole guard.
 */
export async function reviewedShaGate(
  pr: string,
  report: StatusReport,
  marker: string,
  markerFull: string,
  skip: SkipNotice | null,
  onUnstampedPolicy?: (proof: UnstampedSkipPolicyProof) => void,
): Promise<ReviewedShaStop | null> {
  if (marker === "")
    return unstampedSkipGate(pr, report, skip, onUnstampedPolicy);
  report.reviewedSha = marker;
  report.reviewedShaSource = "comment-marker";
  if (marker.length !== 40) {
    if (markerFull === "") {
      return {
        state: "STALE_REVIEW",
        reason: `${reviewerLabel()} recorded reviewing the abbreviated ${marker}, which cannot be resolved to a full commit id here — refusing to accept a prefix of the PR head (${report.apiHead}) as proof it reviewed this commit`,
      };
    }
    report.reviewedSha = markerFull;
  }
  if (markerFull === report.apiHead) return contradictedStamp(report, skip);
  const named = marker === markerFull ? marker : `${marker} (${markerFull})`;
  return skippedHeadGate(report, markerFull, named, skip);
}

/** A stamp naming this head holds unless a skip notice names it too. */
async function contradictedStamp(
  report: StatusReport,
  skip: SkipNotice | null,
): Promise<ReviewedShaStop | null> {
  // A stamp and a skip notice that both name this head contradict each
  // other: neither shows which one the reviewer meant, so fail closed.
  if (skip === null || !(await noticeNamesHead(skip.head, report.apiHead)))
    return null;
  return {
    state: "STALE_REVIEW",
    reason: `${reviewerLabel()} recorded reviewing the PR head ${report.apiHead} and also a skip notice naming it ("${skip.text}") — contradictory evidence, so no review of this head is taken as proven. Have this head reviewed again, then re-arm`,
  };
}

/** A stamp for an earlier head: stale, unless a skip notice for this head covers an identical diff. */
async function skippedHeadGate(
  report: StatusReport,
  markerFull: string,
  named: string,
  skip: SkipNotice | null,
): Promise<ReviewedShaStop | null> {
  const stale: ReviewedShaStop = {
    state: "STALE_REVIEW",
    reason: `${reviewerLabel()} last recorded reviewing ${named}, but the PR head is ${report.apiHead}`,
  };
  if (skip === null || (await resolveMarkerSha(skip.head)) !== report.apiHead)
    return stale;
  const notice = `its skip notice for this head reads "${skip.text}"`;
  const commits = [report.baseHead, markerFull, report.apiHead];
  let same = await sameChange(report.baseHead, markerFull, report.apiHead);
  if (typeof same !== "boolean") {
    const fetched = await fetchMissing(commits);
    if (fetched !== null) same = { failed: `${same.failed}; ${fetched}` };
    else same = await sameChange(report.baseHead, markerFull, report.apiHead);
  }
  if (typeof same !== "boolean") {
    return {
      state: "INDETERMINATE",
      reason: `${reviewerLabel()} skipped the PR head ${report.apiHead} and last recorded reviewing ${named}, but the pull request's diff at the two cannot be compared in this clone against the base ${report.baseHead} (git: ${same.failed}) — re-run once the commits can be read`,
    };
  }
  if (same) {
    report.reviewedShaSource = "skip-notice";
    return null;
  }
  return {
    state: "REVIEW_SKIPPED",
    reason: `${reviewerLabel()} skipped the PR head ${report.apiHead} and last recorded reviewing ${named}; ${notice}, and the pull request's diff at ${report.apiHead} differs from its diff at ${markerFull}, so no review of this head will come and the drive cannot converge on it. Fix: review the change since ${markerFull} yourself and have ${reviewerLabel()} review this head, or push a commit it reviews; then re-arm`,
  };
}

async function unstampedSkipGate(
  pr: string,
  report: StatusReport,
  skip: SkipNotice | null,
  onUnstampedPolicy?: (proof: UnstampedSkipPolicyProof) => void,
): Promise<ReviewedShaStop | null> {
  if (skip === null || (await resolveMarkerSha(skip.head)) !== report.apiHead) {
    report.reviewedSha = report.apiHead;
    report.reviewedShaSource = "check-run";
    return null;
  }
  const notice = `its skip notice for this head reads "${skip.text}"`;
  const excluded = await skipExcludedPathsAt(pr, report);
  if ("reason" in excluded) return skippedStop(report, notice, excluded.reason);
  onUnstampedPolicy?.(excluded.proof);
  const diffStop = await checkExcludedBases(
    report,
    notice,
    new Set(excluded.paths),
    excluded.policyBase,
  );
  if (diffStop !== null) return diffStop;
  report.reviewedSha = report.apiHead;
  report.reviewedShaSource = "skip-notice";
  return null;
}

async function checkExcludedBases(
  report: StatusReport,
  notice: string,
  excluded: ReadonlySet<string>,
  policyBase: string,
): Promise<ReviewedShaStop | null> {
  const bases =
    policyBase === report.baseHead
      ? [report.baseHead]
      : [report.baseHead, policyBase];
  for (const base of bases) {
    const remaining = await changedPathsOutsideExcluded(
      base,
      report.apiHead,
      excluded,
    );
    if (typeof remaining === "string")
      return skippedStop(
        report,
        notice,
        `Jig cannot read the pull request diff after applying review.skip_excluded_paths (${remaining})`,
      );
    if (remaining !== 0)
      return skippedStop(
        report,
        notice,
        `the pull request still changes ${remaining} path${remaining === 1 ? "" : "s"} outside review.skip_excluded_paths`,
      );
  }
  return null;
}

function skippedStop(
  report: StatusReport,
  notice: string,
  why: string,
): ReviewedShaStop {
  return {
    state: "REVIEW_SKIPPED",
    reason: `${reviewerLabel()} skipped the PR head ${report.apiHead}; ${notice}, but ${why}. Have this head reviewed, then re-arm`,
  };
}

/**
 * Count paths in the PR diff that the reviewer's configured exact excludes do not
 * cover. Rename detection is disabled, so a rename is a deletion and an
 * addition and both exact paths must be excluded. Submodules stay visible.
 */
async function changedPathsOutsideExcluded(
  base: string,
  head: string,
  excluded: ReadonlySet<string>,
): Promise<number | string> {
  const mergeBase = await localGit([
    "--no-replace-objects",
    "merge-base",
    "--all",
    base,
    head,
  ]);
  const from = mergeBase.stdout.trim();
  if (mergeBase.bufferExceeded || mergeBase.code !== 0 || from === "")
    return gitFailure(`merge-base ${base} ${head}`, mergeBase.stderrTail)
      .failed;
  if (from.includes("\n")) return "the pull request has multiple merge bases";
  const changed = await localGit([
    "--no-replace-objects",
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--ignore-submodules=none",
    "--no-relative",
    from,
    head,
    "--",
  ]);
  if (changed.bufferExceeded || changed.code !== 0)
    return gitFailure(`diff --name-only ${from} ${head}`, changed.stderrTail)
      .failed;
  const paths = changed.stdout.split("\0");
  if (paths.pop() !== "")
    return "git returned a malformed NUL-delimited path list";
  let remaining = 0;
  for (const path of paths) {
    if (path === "") return "git returned an empty path";
    if (!excluded.has(path)) remaining += 1;
  }
  return remaining;
}

/** Review exclusions are policy, so only the PR base branch may supply them. */
async function skipExcludedPathsAt(
  pr: string,
  report: StatusReport,
): Promise<
  | { paths: string[]; policyBase: string; proof: UnstampedSkipPolicyProof }
  | { reason: string }
> {
  const configured = await excludedPathsConfig(pr, report);
  if ("reason" in configured) return configured;
  const value = configured.value;
  if (!Array.isArray(value))
    return {
      reason:
        "review.skip_excluded_paths on the pull request base is not a list of exact repository-relative UTF-8 paths",
    };
  const paths: string[] = [];
  for (const path of value) {
    if (typeof path !== "string" || !isExactRepositoryPath(path))
      return {
        reason:
          "review.skip_excluded_paths on the pull request base contains a path that is not an exact repository-relative UTF-8 path",
      };
    paths.push(path);
  }
  if (new Set(paths).size !== paths.length)
    return {
      reason:
        "review.skip_excluded_paths on the pull request base names a path more than once",
    };
  return { paths, policyBase: configured.policyBase, proof: configured.proof };
}

/** Whether `older` is an ancestor of (or equal to) `newer` in the driven clone. */
async function isAncestor(older: string, newer: string): Promise<boolean> {
  if (older === newer) return true;
  const r = await localGit([
    "--no-replace-objects",
    "merge-base",
    "--is-ancestor",
    older,
    newer,
  ]);
  return r.code === 0;
}

/** The raw `review.skip_excluded_paths` value from a freshly resolved reviewed policy. */
async function excludedPathsConfig(
  pr: string,
  report: StatusReport,
): Promise<
  | { value: unknown; policyBase: string; proof: UnstampedSkipPolicyProof }
  | { reason: string }
> {
  // Always refresh the reviewed policy on an unstamped skip rather than
  // reusing an inherited DRIVE_PR_POLICY_BASE from an earlier poll, and bind
  // that observation to the base branch and commit being judged.
  if (report.baseRefName === "")
    return {
      reason:
        "the evaluated pull request snapshot carried no base branch name, so the refreshed policy branch cannot be verified against it",
    };
  const root = process.env.DRIVE_PR_WORKTREE || undefined;
  const policy = await resolvePolicyBase(pr, root);
  if ("error" in policy)
    return {
      reason: `the reviewed policy base could not be resolved (${policy.error})`,
    };
  if (policy.branch !== report.baseRefName)
    return {
      reason: `the refreshed policy targets '${policy.branch}', which does not match the evaluated base '${report.baseRefName}'`,
    };
  if (!(await isAncestor(report.baseHead, policy.commit)))
    return {
      reason: `the refreshed policy base (${policy.commit}) does not cover the evaluated base commit (${report.baseHead})`,
    };
  const source: "base" | "integration" =
    policy.bound === undefined ? "base" : "integration";
  const commit = policy.bound ?? policy.commit;
  const snapshot = readSnapshotAt(
    commit,
    policy.bound === undefined ? "pull request base" : "DRIVE_PR_POLICY_BOUND",
    source,
    process.env,
    root ?? consumerRoot(),
    false,
  );
  if (snapshot.from === "unreadable")
    return {
      reason: `the pull request base configuration cannot be read (${snapshot.reason})`,
    };
  if (snapshot.from !== "base")
    return { reason: "the pull request base configuration cannot be read" };
  const skipPolicy = reviewSkipPolicy(snapshot.values.review);
  if ("reason" in skipPolicy) return skipPolicy;
  const proof: UnstampedSkipPolicyProof = {
    branch: policy.branch,
    commit: policy.commit,
    source,
    ...(policy.bound === undefined ? {} : { bound: policy.bound }),
    ...(policy.boundBranch === undefined
      ? {}
      : { boundBranch: policy.boundBranch }),
  };
  return { value: skipPolicy.value, policyBase: policy.commit, proof };
}

function describePolicyProof(proof: UnstampedSkipPolicyProof): string {
  const base = `${proof.branch}@${proof.commit}`;
  return proof.bound === undefined
    ? `${proof.source}:${base}`
    : `${proof.source}:${base} (bound ${proof.boundBranch ?? "integration"}@${proof.bound})`;
}

/** Re-sample the live reviewed policy before a terminal claim resting on an unstamped skip. */
export async function recheckUnstampedSkipPolicy(
  pr: string,
  proof: UnstampedSkipPolicyProof,
): Promise<PolicyRecheckStop | null> {
  const root = process.env.DRIVE_PR_WORKTREE || undefined;
  const current = await resolvePolicyBase(pr, root);
  if ("error" in current)
    return {
      state: "INDETERMINATE",
      reason: `cannot re-read the reviewed policy base for #${pr} to confirm the unstamped skip policy still holds (${current.error})`,
    };
  const currentProof: UnstampedSkipPolicyProof = {
    branch: current.branch,
    commit: current.commit,
    source: current.bound === undefined ? "base" : "integration",
    ...(current.bound === undefined ? {} : { bound: current.bound }),
    ...(current.boundBranch === undefined
      ? {}
      : { boundBranch: current.boundBranch }),
  };
  if (
    currentProof.branch !== proof.branch ||
    currentProof.commit !== proof.commit ||
    currentProof.source !== proof.source ||
    currentProof.bound !== proof.bound ||
    currentProof.boundBranch !== proof.boundBranch
  ) {
    return {
      state: "HEAD_MOVED",
      reason: `#${pr}'s reviewed policy changed while this evaluation ran (${describePolicyProof(proof)} -> ${describePolicyProof(currentProof)}) — the unstamped skip policy above is stale, so no terminal claim about it holds`,
    };
  }
  return null;
}

/** Compare the closing snapshot's base branch; require it whenever an unstamped skip policy was used. */
export function closingBaseRefStop(
  pr: string,
  openingBaseRefName: string,
  closingBaseRefName: string,
  proof: UnstampedSkipPolicyProof | null,
): PolicyRecheckStop | null {
  if (proof !== null) {
    if (closingBaseRefName === "")
      return {
        state: "INDETERMINATE",
        reason: `cannot re-read #${pr}'s base branch name to confirm the unstamped skip policy still applies`,
      };
    if (closingBaseRefName !== proof.branch)
      return {
        state: "HEAD_MOVED",
        reason: `#${pr}'s base branch changed from ${proof.branch} to ${closingBaseRefName} while this evaluation ran — the unstamped skip policy above describes the old base, so no terminal claim about it holds`,
      };
    return null;
  }
  if (
    openingBaseRefName !== "" &&
    closingBaseRefName !== "" &&
    closingBaseRefName !== openingBaseRefName
  ) {
    return {
      state: "HEAD_MOVED",
      reason: `#${pr}'s base branch changed from ${openingBaseRefName} to ${closingBaseRefName} while this evaluation ran — mergeability and reviewer witnesses above describe the old base, so no terminal claim about it holds`,
    };
  }
  return null;
}

/** `review.skip_excluded_paths` from the review section of the base configuration. */
function reviewSkipPolicy(
  review: unknown,
): { value: unknown } | { reason: string } {
  if (review != null && !isRecord(review))
    return {
      reason: "the pull request base's review section is not a mapping",
    };
  const value = review?.skip_excluded_paths;
  if (value === undefined || value === null)
    return {
      reason:
        "the pull request base configures no review.skip_excluded_paths policy",
    };
  return { value };
}

function isExactRepositoryPath(path: string): boolean {
  if (
    path === "" ||
    path.trim() === "" ||
    path.includes("\0") ||
    /[\r\n\u2028\u2029]/.test(path)
  )
    return false;
  if (/^[A-Za-z]:[\\/]/.test(path)) return false;
  if (path.startsWith("\\")) return false;
  if (isAbsolute(path) || path.startsWith("/")) return false;
  return path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Fetch whichever of `commits` this clone does not hold from the drive's
 * remote (`repository.remote`), under the fetch deadline. A commit id names
 * its content, so whichever remote serves it serves the right one. `null`
 * when it ran; else why it could not.
 */
async function fetchMissing(commits: string[]): Promise<string | null> {
  const missing: string[] = [];
  for (const commit of new Set(commits)) {
    const held = await localGit(["cat-file", "-e", `${commit}^{commit}`]);
    if (held.code !== 0) missing.push(commit);
  }
  if (missing.length === 0) return "every commit is in this clone";
  const top = await localGit(["rev-parse", "--show-toplevel"]);
  const remote = readRemoteName(consumerRoot(top.stdout.trim() || undefined));
  if ("error" in remote) return `no remote to fetch from: ${remote.error}`;
  const deadline = fetchTimeoutSeconds();
  const fetch = await localGit(
    ["fetch", "--quiet", "--no-tags", remote.remote, ...missing],
    deadline.ok ? deadline.seconds : 120,
  );
  return fetch.code === 0
    ? null
    : gitFailure(
        `fetch ${remote.remote} ${missing.join(" ")}`,
        fetch.stderrTail,
      ).failed;
}

/**
 * The note a verdict reached through a skip notice carries: which head the
 * reviewer reviewed and why that review stands for the current one.
 */
export function skipNote(report: StatusReport): string {
  return report.reviewedShaSource === "skip-notice"
    ? report.reviewedSha === report.apiHead
      ? ` — ${reviewerLabel()} skipped ${report.apiHead} as having nothing to review after its configured excludes (its skip notice names this head)`
      : ` — ${reviewerLabel()} last reviewed ${report.reviewedSha} and skipped ${report.apiHead} (its skip notice names this head); the pull request's diff is the same at both, so that review stands for this head`
    : "";
}

/**
 * What the merge-ready announcement says the reviewer did, for the
 * `reviewedShaSource` and `reviewedSha` of a converged report.
 */
export function reviewedClaim(
  source: string,
  reviewedSha: string,
  head?: string,
): string {
  if (source === "review-check-run")
    return "completed its check run on this exact head, with no new review to post";
  return source === "skip-notice"
    ? reviewedSha === head
      ? "skipped this head because nothing remained to review after its configured excludes"
      : `reviewed \`${reviewedSha.slice(0, 12)}\` and skipped this head, whose pull-request diff is the same`
    : "completed its review of this exact head";
}

/** Why git could not produce a diff here: a commit not in this clone, say. */
interface GitFailure {
  failed: string;
}

function gitFailure(what: string, tail: string): GitFailure {
  const said = tail.trim().replace(/\s+/g, " ");
  return { failed: said === "" ? `${what} failed` : `${what}: ${said}` };
}

/**
 * Whether the pull request's diff at `reviewed` is the same as at `head`,
 * measured against `base`, or why git cannot answer here.
 *
 * Both patches run from their own merge base. Where the two merge bases are
 * the same commit the patches are compared exactly. Where the base moved, the
 * files it changed between the two merge bases are compared without their
 * index lines and hunk positions, which that move shifts; every other file is
 * still compared exactly. A moved file whose patch cannot be compared that
 * way without loss is reported as different: git's output is decoded as UTF-8
 * (a byte that is not valid becomes U+FFFD, so two binary rewrites can read
 * alike), and a hunk whose old side occurs more than once in the file names no
 * single place once positions are dropped.
 */
async function sameChange(
  base: string,
  reviewed: string,
  head: string,
): Promise<boolean | GitFailure> {
  const [was, now] = await Promise.all([
    changeAt(base, reviewed),
    changeAt(base, head),
  ]);
  if ("failed" in was) return was;
  if ("failed" in now) return now;
  if (was.from === now.from) return was.patch === now.patch;
  const moved = await localGit([
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-relative",
    was.from,
    now.from,
    "--",
  ]);
  if (moved.code !== 0)
    return gitFailure(`diff ${was.from} ${now.from}`, moved.stderrTail);
  const shifted = new Set(moved.stdout.split("\0").filter((p) => p !== ""));
  const [a, b] = await Promise.all([
    normalizedSections(was, shifted),
    normalizedSections(now, shifted),
  ]);
  return a.join("\n") === b.join("\n");
}

/** A hunk header's line numbers, which a base that moved the change shifts. */
const HUNK_POSITION = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

interface Change {
  from: string;
  patch: string;
  /** The changed paths, NUL-delimited by git, in the order the patch lists their files. */
  paths: string[];
}

/**
 * The patch split per file, each file in `shifted` reduced to what a moved base
 * leaves alone. A file that cannot be reduced without loss gets a section no
 * other patch can equal, so the comparison fails closed.
 */
async function normalizedSections(
  change: Change,
  shifted: Set<string>,
): Promise<string[]> {
  const sections = change.patch
    .split(/^(?=diff --git )/m)
    .filter((s) => s !== "");
  // A header spells a path as git quotes it, so a section is matched to its
  // path by position in the same diff's NUL-delimited path list; a count that
  // disagrees leaves no section matched to a path that can be trusted.
  const aligned = sections.length === change.paths.length;
  const out: string[] = [];
  for (const [n, section] of sections.entries()) {
    if (!aligned) {
      out.push(`<<not comparable: ${change.from} ${n}>>`);
      continue;
    }
    const named = change.paths[n];
    const path = named !== undefined && shifted.has(named) ? named : undefined;
    if (path === undefined) out.push(section);
    else if (await losesInformation(change.from, path, section))
      out.push(`<<not comparable: ${change.from} ${n} ${path}>>`);
    else out.push(withoutPositions(section));
  }
  return out;
}

/** A file's patch without the index lines and hunk positions a moved base shifts. */
function withoutPositions(section: string): string {
  return section
    .split("\n")
    .filter((line) => !line.startsWith("index "))
    .map((line) => line.replace(HUNK_POSITION, "@@ @@"))
    .join("\n");
}

/**
 * Whether dropping `section`'s positions would lose which place it changed:
 * its text is not valid UTF-8, the file at `from` cannot be read, or a hunk's
 * old side occurs more than once in it.
 */
async function losesInformation(
  from: string,
  path: string,
  section: string,
): Promise<boolean> {
  if (section.includes("\uFFFD")) return true;
  const old = await localGit(["show", `${from}:${path}`]);
  if (old.code !== 0) return true;
  return oldSides(section).some((block) => {
    const first = old.stdout.indexOf(block);
    return first !== -1 && old.stdout.indexOf(block, first + 1) !== -1;
  });
}

/** Each hunk's old-side text (context and removed lines) of one file's patch. */
function oldSides(section: string): string[] {
  const blocks: string[][] = [];
  for (const line of section.split("\n")) {
    if (HUNK_POSITION.test(line)) blocks.push([]);
    else if (line.startsWith(" ") || line.startsWith("-"))
      blocks.at(-1)?.push(line.slice(1));
  }
  return blocks.filter((b) => b.length > 0).map((b) => b.join("\n"));
}

async function changeAt(
  base: string,
  head: string,
): Promise<Change | GitFailure> {
  const mergeBase = await localGit(["merge-base", base, head]);
  const from = mergeBase.stdout.trim();
  if (mergeBase.code !== 0 || from === "")
    return gitFailure(`merge-base ${base} ${head}`, mergeBase.stderrTail);
  const flags = [
    "diff",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--no-ext-diff",
    "--no-textconv",
    "--text",
    "--no-renames",
    "--no-relative",
    "--ignore-submodules=none",
  ];
  const [diff, names] = await Promise.all([
    localGit([...flags, "--unified=3", from, head, "--"]),
    localGit([...flags, "--name-only", "-z", from, head, "--"]),
  ]);
  if (diff.code !== 0)
    return gitFailure(`diff ${from} ${head}`, diff.stderrTail);
  if (names.code !== 0)
    return gitFailure(`diff --name-only ${from} ${head}`, names.stderrTail);
  return {
    from,
    patch: diff.stdout,
    paths: names.stdout.split("\0").filter((p) => p !== ""),
  };
}
