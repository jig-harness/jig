/**
 * Reads a repository's policy branch and its configuration from the forge
 * with `gh`, never from a checkout: the repository `gh` names for a path or
 * a slug, its default branch, a pull request's policy (`pullPolicy`), and
 * the configuration a branch holds at its tip (`branchPolicy`). Every call
 * runs under `ghCall`'s deadline.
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
  signal?: AbortSignal,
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
    ...(signal === undefined ? {} : { signal }),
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
  signal?: AbortSignal,
): Promise<
  { ok: true; value: string } | { ok: false; failure: CausedFailure<Code> }
> {
  const answer = await ghAnswer(args, cwd, timeoutSec, repository, signal);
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
  signal?: AbortSignal,
): Promise<Outcome<unknown, "unreadable">> {
  const text = await gh(
    args,
    "unreadable",
    cwd,
    timeoutSec,
    repository,
    signal,
  );
  return text.ok ? parsed(text.value, what) : text;
}

/** The forge repository a checkout belongs to, or the one `slug` names, and its default branch. */
export async function repoTarget(
  path: string,
  slug?: string,
  signal?: AbortSignal,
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
    undefined,
    undefined,
    signal,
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

/** Pull request `pr`'s base branch, as the forge names it now. */
async function pullBase(
  repo: ForgeRepo,
  pr: number,
  signal?: AbortSignal,
): Promise<Outcome<string, "unreadable">> {
  const view = await repoJson(repo, `pulls/${pr}`, "the pull request", signal);
  if (!view.ok) return view;
  const base =
    isRecord(view.value) && isRecord(view.value.base)
      ? view.value.base.ref
      : undefined;
  return typeof base === "string" && base !== ""
    ? ok(base)
    : unreadable(`PR #${pr} of ${repo.slug} names no base branch`);
}

/** What the forge answers about `repo` at `path`, parsed; `what` names it in the failure. */
function repoJson(
  repo: ForgeRepo,
  path: string,
  what: string,
  signal?: AbortSignal,
): Promise<Outcome<unknown, "unreadable">> {
  return ghJson(
    ["api", `repos/${repo.slug}/${path}`],
    what,
    undefined,
    undefined,
    repo.slug,
    signal,
  );
}

/**
 * The commit `branch` stands at. A branch the forge does not have is a
 * failure: the rules of such a branch read as an empty list, and a file on
 * it as a missing file, so neither answer means anything before this one.
 */
async function branchCommit(
  repo: ForgeRepo,
  branch: string,
  signal?: AbortSignal,
): Promise<Outcome<string, "unreadable">> {
  const where = `the branch ${branch} of ${repo.slug}`;
  const read = await repoJson(
    repo,
    `git/ref/heads/${pathPart(branch)}`,
    where,
    signal,
  );
  if (!read.ok)
    return failed(
      "unreadable",
      `${where} could not be found: ${read.failure.reason}`,
      read.failure.cause,
    );
  const object = isRecord(read.value) ? read.value.object : undefined;
  const sha = isRecord(object) ? object.sha : undefined;
  return typeof sha === "string" && sha !== ""
    ? ok(sha)
    : unreadable(`${where} names no commit`);
}

/** The `pull_request` rules the forge applies to `branch`: those of its active rulesets, each naming its ruleset. */
async function pullRequestRules(
  repo: ForgeRepo,
  branch: string,
  signal?: AbortSignal,
): Promise<Outcome<Record<string, unknown>[], "unreadable">> {
  const rules = await repoJson(
    repo,
    `rules/branches/${pathPart(branch)}?per_page=100`,
    `the rules of ${branch}`,
    signal,
  );
  if (!rules.ok) return rules;
  return Array.isArray(rules.value)
    ? ok(rules.value.filter(isRecord).filter((r) => r.type === "pull_request"))
    : unreadable(`the rules of ${repo.slug}@${branch} are not a list`);
}

/**
 * Whether the forge requires a pull request for changes into `branch`: an
 * active ruleset's `pull_request` rule applies to it, so nobody with plain
 * push rights can loosen the policy it holds.
 *
 * A ruleset's bypass list does not disqualify the branch. Who may bypass
 * the rule is the administrators' explicit choice, exactly as on the default
 * branch, whose policy is trusted with the same kind of bypass. An actor the
 * default branch's rules do not let past is reported (`warnOfBypass`), never
 * refused.
 */
async function requiresPullRequest(
  repo: ForgeRepo,
  branch: string,
  signal?: AbortSignal,
): Promise<Outcome<boolean, "unreadable">> {
  const rules = await pullRequestRules(repo, branch, signal);
  if (!rules.ok) return rules;
  if (rules.value.length > 0) {
    await warnOfBypass(repo, branch, rules.value, signal);
    return ok(true);
  }
  // No rule applies to a branch that does not exist either.
  const exists = await branchCommit(repo, branch, signal);
  return exists.ok ? ok(false) : exists;
}

/** Who may bypass the rulesets of `rules`, by actor; `hidden` when the forge does not show one's list. */
async function bypassActors(
  repo: ForgeRepo,
  rules: readonly Record<string, unknown>[],
  signal?: AbortSignal,
): Promise<{ actors: Set<string>; hidden: boolean }> {
  const actors = new Set<string>();
  let hidden = false;
  for (const id of new Set(rules.map((rule) => rule.ruleset_id))) {
    // The forge leaves the list out for a reader without write access to the ruleset.
    const read =
      typeof id === "number"
        ? await repoJson(repo, `rulesets/${id}`, `ruleset ${id}`, signal)
        : null;
    const listed =
      read?.ok && isRecord(read.value) ? read.value.bypass_actors : undefined;
    if (!Array.isArray(listed)) hidden = true;
    else
      for (const actor of listed.filter(isRecord))
        actors.add(
          [actor.actor_type, actor.actor_id].filter((v) => v != null).join(" "),
        );
  }
  return { actors, hidden };
}

/** The branches this process has already compared, so each warns once. */
const compared = new Set<string>();

/**
 * Say on standard error which actors `branch`'s rulesets let past its pull
 * request rule and the default branch's do not. Where the forge does not
 * show a list, nothing is said and nothing fails: a missing list proves
 * neither.
 */
async function warnOfBypass(
  repo: ForgeRepo,
  branch: string,
  rules: readonly Record<string, unknown>[],
  signal?: AbortSignal,
): Promise<void> {
  const key = `${repo.slug}@${branch}`;
  if (branch === repo.defaultBranch || compared.has(key)) return;
  compared.add(key);
  const own = await bypassActors(repo, rules, signal);
  if (own.actors.size === 0) return;
  const defaults = await pullRequestRules(repo, repo.defaultBranch, signal);
  if (!defaults.ok) return;
  const theirs = await bypassActors(repo, defaults.value, signal);
  if (theirs.hidden) return;
  const extra = [...own.actors].filter((actor) => !theirs.actors.has(actor));
  if (extra.length > 0)
    console.error(
      `warning: ${key} supplies repository policy, and its rulesets let ${extra.join(", ")} bypass the pull request rule, which the rules of the default branch ${repo.defaultBranch} do not`,
    );
}

/**
 * `requiresPullRequest` for the repository the checkout at `path` belongs
 * to (or the explicitly named repository), as a policy read's guard of a
 * base other than the default branch.
 */
export function reviewedBranchOf(
  path: string,
  slug?: string | null,
): (branch: string) => Promise<Outcome<boolean, "unreadable">> {
  let repo: Promise<Outcome<ForgeRepo, "unreadable">> | undefined;
  return async (branch) => {
    if (slug === null)
      return unreadable(
        "the claim policy remote does not name a GitHub repository",
      );
    repo ??= repoTarget(path, slug);
    const target = await repo;
    return target.ok ? requiresPullRequest(target.value, branch) : target;
  };
}

/** The file one commit of one branch holds; `null` when it has none. */
export interface BranchPolicy {
  branch: string;
  commit: string;
  config: string | null;
}

/**
 * Pull request `pr`'s policy: the file at `path` (`.config/jig.yaml` by
 * default) on the branch it merges into, never its head's. A pull request
 * chooses its own base, so a base other than the
 * default branch counts only when the forge requires a pull request for
 * changes into it (`requiresPullRequest`). A base the forge leaves open to
 * direct pushes, such as a stacked layer's branch, gives way to the default
 * branch's policy.
 *
 * The base is read once and the policy at one commit, then the base is read
 * again: a pull request retargeted meanwhile is refused, so the caller never
 * applies one base's policy to work that merges into another. A read that
 * fails, one `signal` ends included, fails the whole: the caller fails closed.
 */
export async function pullPolicy(
  repo: ForgeRepo,
  pr: number,
  path: string = OVERLAY_RELPATH,
  signal?: AbortSignal,
): Promise<Outcome<BranchPolicy, "unreadable">> {
  const base = await pullBase(repo, pr, signal);
  if (!base.ok) return base;
  const own =
    base.value === repo.defaultBranch
      ? ok(true)
      : await requiresPullRequest(repo, base.value, signal);
  if (!own.ok) return own;
  const policy = await branchPolicy(
    repo,
    own.value ? base.value : repo.defaultBranch,
    path,
    signal,
  );
  if (!policy.ok) return policy;
  const now = await pullBase(repo, pr, signal);
  if (!now.ok) return now;
  return now.value === base.value
    ? policy
    : unreadable(
        `PR #${pr} was retargeted from ${base.value} to ${now.value} while its policy was read: run this again`,
      );
}

/**
 * The file at `path` (`.config/jig.yaml` by default) as `branch` holds it
 * on the forge at its tip, never a checkout's copy. The branch is resolved
 * to a commit first, so a missing file is told apart from a missing branch.
 */
export async function branchPolicy(
  repo: ForgeRepo,
  branch: string,
  path: string = OVERLAY_RELPATH,
  signal?: AbortSignal,
): Promise<Outcome<BranchPolicy, "unreadable">> {
  const commit = await branchCommit(repo, branch, signal);
  if (!commit.ok) return commit;
  const config = await fileAt(repo, commit.value, path, signal);
  return config.ok
    ? ok({ branch, commit: commit.value, config: config.value })
    : config;
}

/**
 * One file as `commit`, a commit the forge has, holds it, by its
 * repository-relative path; `null` when the commit has no such file.
 */
async function fileAt(
  repo: ForgeRepo,
  commit: string,
  path: string,
  signal?: AbortSignal,
): Promise<Outcome<string | null, "unreadable">> {
  const where = `${path} on ${repo.slug}@${commit}`;
  const r = await ghCall(
    ["api", `repos/${repo.slug}/contents/${pathPart(path)}?ref=${commit}`],
    {
      stderr: "pipe",
      env: ghRepoEnv(),
      ...(signal === undefined ? {} : { signal }),
    },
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
