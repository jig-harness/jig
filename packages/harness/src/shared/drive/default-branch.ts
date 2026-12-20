/**
 * Reads a repository's policy branch and its configuration from the forge
 * with `gh`, never from a checkout: the repository `gh` names for a path or
 * a slug, its default branch, the branch a pull request's policy comes from
 * (`pullPolicyBranch`), and the files a branch holds. Every call runs under
 * `ghCall`'s deadline.
 */
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { ghRepoEnvFor } from "../../../../../plugin/shared/gh-repo-env.ts";
import { OVERLAY_RELPATH } from "../../../../../plugin/shared/config-layers.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  type CausedFailure,
  failedBy,
  type OutboundFailure,
} from "../../../../../plugin/shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../../plugin/shared/outbound/github.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import { ghCall, ghRepoEnv } from "../../../../../plugin/shared/drive/proc.ts";

/** One repository as a read of its default branch names it. */
export interface ForgeRepo {
  /** The local checkout the read named. */
  path: string;
  /** `owner/name` on the forge. */
  slug: string;
  defaultBranch: string;
}

/** A failed read: the forge's answer did not read. */
function unreadable(reason: string): Outcome<never, "unreadable"> {
  return failed("unreadable", reason);
}

/**
 * What `gh` printed; or why it did not answer, with the call's failure class.
 * `repository` (`owner/name`) is named in `GH_REPO` for a call whose
 * arguments do not name the repository it is about.
 */
async function ghAnswer(
  args: string[],
  cwd?: string,
  timeoutSec?: number,
  repository?: string,
): Promise<
  | { ok: true; value: string }
  | { ok: false; reason: string; outbound: OutboundFailure }
> {
  const began = currentMs();
  const r = await ghCall(args, {
    stderr: "pipe",
    env: ghRepoEnvFor(repository ?? null),
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeoutSec === undefined ? {} : { timeoutSec }),
  });
  const outbound = ghRunFailure(r, currentMs() - began);
  if (outbound === null) return ok(r.stdout);
  const tail = r.stderr.trim().split("\n").at(-1) ?? "";
  return {
    ok: false,
    reason: `gh ${args.slice(0, 2).join(" ")} exited ${r.code}${tail === "" ? "" : `: ${tail}`}`,
    outbound,
  };
}

/** What `gh` printed, or why it did not answer under `code`, carrying the call's failure class. */
async function gh<Code extends string>(
  args: string[],
  code: Code,
  cwd?: string,
  timeoutSec?: number,
  repository?: string,
): Promise<
  { ok: true; value: string } | { ok: false; failure: CausedFailure<Code> }
> {
  const answer = await ghAnswer(args, cwd, timeoutSec, repository);
  return answer.ok ? answer : failedBy(code, answer.outbound, answer.reason);
}

function parsed(text: string, what: string): Outcome<unknown, "unreadable"> {
  try {
    return ok(JSON.parse(text));
  } catch (error) {
    return failed("unreadable", `${what} is not JSON`, error);
  }
}

/** What a `gh` read answered, parsed as JSON; `what` names it in the failure. */
async function ghJson(
  args: string[],
  what: string,
  cwd?: string,
  timeoutSec?: number,
  repository?: string,
): Promise<Outcome<unknown, "unreadable">> {
  const text = await gh(args, "unreadable", cwd, timeoutSec, repository);
  return text.ok ? parsed(text.value, what) : text;
}

/** The forge repository a checkout belongs to, or the one `slug` names, and its default branch. */
export async function repoTarget(
  path: string,
  slug?: string,
): Promise<Outcome<ForgeRepo, "unreadable">> {
  const read = await ghJson(
    [
      "repo",
      "view",
      ...(slug === undefined ? [] : [slug]),
      "--json",
      "nameWithOwner,defaultBranchRef",
    ],
    "the repository view",
    path,
  );
  if (!read.ok) return read;
  const out = read.value;
  const named = isRecord(out) ? out.nameWithOwner : undefined;
  const branch =
    isRecord(out) && isRecord(out.defaultBranchRef)
      ? out.defaultBranchRef.name
      : undefined;
  if (typeof named !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(named))
    return unreadable("the repository view names no owner/name");
  if (typeof branch !== "string" || branch === "")
    return unreadable(`${named} reports no default branch`);
  return ok({ path, slug: named, defaultBranch: branch });
}

/** A repository-relative path or branch name, each part encoded for a URL path. */
const pathPart = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

/** The branch a policy is read from, and why that one, for the reader's lines. */
export interface PolicyBranch {
  branch: string;
  why: string;
}

/** Pull request `pr`'s base branch, as the forge names it now. */
export async function pullBase(
  repo: ForgeRepo,
  pr: number,
): Promise<Outcome<string, "unreadable">> {
  const view = await ghJson(
    ["api", `repos/${repo.slug}/pulls/${pr}`],
    "the pull request",
    undefined,
    undefined,
    repo.slug,
  );
  if (!view.ok) return view;
  const base =
    isRecord(view.value) && isRecord(view.value.base)
      ? view.value.base.ref
      : undefined;
  return typeof base === "string" && base !== ""
    ? ok(base)
    : unreadable(`PR #${pr} of ${repo.slug} names no base branch`);
}

/**
 * Whether the forge takes changes into `branch` by pull request only: a
 * ruleset's `pull_request` rule applies to it, so what it holds was
 * reviewed as the default branch's is.
 */
async function requiresPullRequest(
  repo: ForgeRepo,
  branch: string,
): Promise<Outcome<boolean, "unreadable">> {
  const rules = await ghJson(
    [
      "api",
      `repos/${repo.slug}/rules/branches/${pathPart(branch)}?per_page=100`,
    ],
    `the rules of ${branch}`,
    undefined,
    undefined,
    repo.slug,
  );
  if (!rules.ok) return rules;
  return Array.isArray(rules.value)
    ? ok(rules.value.some((r) => isRecord(r) && r.type === "pull_request"))
    : unreadable(`the rules of ${repo.slug}@${branch} are not a list`);
}

/**
 * `requiresPullRequest` for the repository the checkout at `path` belongs
 * to, as a policy read's guard of a base other than the default branch.
 */
export function reviewedBranchOf(
  path: string,
): (branch: string) => Promise<Outcome<boolean, "unreadable">> {
  let repo: Promise<Outcome<ForgeRepo, "unreadable">> | undefined;
  return async (branch) => {
    repo ??= repoTarget(path);
    const target = await repo;
    return target.ok ? requiresPullRequest(target.value, branch) : target;
  };
}

/**
 * The branch pull request `pr`'s policy is read from: the branch it merges
 * into, as the forge names its base now, never its head. A pull request
 * chooses its own base, so a base other than the default branch counts
 * only when the forge takes changes into it by pull request only
 * (`requiresPullRequest`). A base the forge leaves open to direct pushes,
 * such as a stacked layer's branch, gives way to the default branch's
 * policy. A read that fails fails the whole: the caller fails closed.
 */
export async function pullPolicyBranch(
  repo: ForgeRepo,
  pr: number,
): Promise<Outcome<PolicyBranch, "unreadable">> {
  const base = await pullBase(repo, pr);
  if (!base.ok) return base;
  if (base.value === repo.defaultBranch)
    return ok({
      branch: base.value,
      why: `PR #${pr}'s base, the default branch`,
    });
  const reviewed = await requiresPullRequest(repo, base.value);
  if (!reviewed.ok) return reviewed;
  return reviewed.value
    ? ok({
        branch: base.value,
        why: `PR #${pr}'s base, which takes changes through pull requests only`,
      })
    : ok({
        branch: repo.defaultBranch,
        why: `PR #${pr}'s base ${base.value} takes direct pushes, so the default branch's policy applies`,
      });
}

/**
 * The repository's configuration file as `branch` holds it on the forge,
 * never a checkout's copy; `null` when the branch has none.
 */
export async function branchConfig(
  repo: ForgeRepo,
  branch: string,
): Promise<Outcome<string | null, "unreadable">> {
  return branchFile(repo, branch, OVERLAY_RELPATH);
}

/**
 * One file as `branch` holds it on the forge, by its repository-relative
 * path; `null` when the branch has no such file.
 */
async function branchFile(
  repo: ForgeRepo,
  branch: string,
  path: string,
): Promise<Outcome<string | null, "unreadable">> {
  const where = `${path} on ${repo.slug}@${branch}`;
  const r = await ghCall(
    [
      "api",
      `repos/${repo.slug}/contents/${pathPart(path)}?ref=${encodeURIComponent(branch)}`,
    ],
    { stderr: "pipe", env: ghRepoEnv() },
  );
  const outbound = ghRunFailure(r);
  if (outbound !== null) {
    if (outbound.code === "not-found") return ok(null);
    const tail = r.stderr.trim().split("\n").at(-1) ?? "";
    return failedBy(
      "unreadable",
      outbound,
      `${where} could not be read (gh exited ${r.code}${tail === "" ? "" : `: ${tail}`})`,
    );
  }
  const read = parsed(r.stdout, "the contents answer");
  if (!read.ok) return read;
  const file = read.value;
  if (
    !isRecord(file) ||
    file.encoding !== "base64" ||
    typeof file.content !== "string"
  )
    return unreadable(`${where} came back without base64 content`);
  return ok(Buffer.from(file.content, "base64").toString("utf8"));
}
