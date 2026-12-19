/**
 * Reads a repository's default branch and its configuration from the forge
 * with `gh`, never from a checkout: the repository `gh` names for a path or
 * a slug, its default branch, and the files that branch holds. Every call
 * runs under `ghCall`'s deadline.
 */
import { isRecord } from "../../../../shared/guards.ts";
import { ghRepoEnvFor } from "../../../../shared/gh-repo-env.ts";
import { OVERLAY_RELPATH } from "../../../../shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../../../shared/outcome.ts";
import {
  type CausedFailure,
  failedBy,
  type OutboundFailure,
} from "../../../../shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../shared/outbound/github.ts";
import { currentMs } from "../../../../shared/time.ts";
import { ghCall, ghRepoEnv } from "../../../../shared/drive/proc.ts";

/** One repository as a read of its default branch names it. */
export interface ForgeRepo {
  /** The local checkout the read named. */
  path: string;
  /** `owner/name` on the forge. */
  slug: string;
  defaultBranch: string;
}

/** A failed read: the forge's answer did not read. */
export function unreadable(reason: string): Outcome<never, "unreadable"> {
  return failed("unreadable", reason);
}

/**
 * What `gh` printed; or why it did not answer, with the call's failure class.
 * `repository` (`owner/name`) is named in `GH_REPO` for a call whose
 * arguments do not name the repository it is about.
 */
export async function ghAnswer(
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
export async function gh<Code extends string>(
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

export function parsed(
  text: string,
  what: string,
): Outcome<unknown, "unreadable"> {
  try {
    return ok(JSON.parse(text));
  } catch (error) {
    return failed("unreadable", `${what} is not JSON`, error);
  }
}

/** What a `gh` read answered, parsed as JSON; `what` names it in the failure. */
export async function ghJson(
  args: string[],
  what: string,
  cwd?: string,
  timeoutSec?: number,
  repository?: string,
): Promise<Outcome<unknown, "unreadable">> {
  const text = await gh(args, "unreadable", cwd, timeoutSec, repository);
  return text.ok ? parsed(text.value, what) : text;
}

/** What a `gh` call printed, as text, or why it did not answer. */
export const ghText = (args: string[], timeoutSec?: number, slug?: string) =>
  gh(args, "unreadable", undefined, timeoutSec, slug);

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

/**
 * The repository's configuration file as its default branch holds it on
 * the forge, never a checkout's copy; `null` when the branch has none.
 */
export async function defaultBranchConfig(
  repo: ForgeRepo,
): Promise<Outcome<string | null, "unreadable">> {
  return defaultBranchFile(repo, OVERLAY_RELPATH);
}

/**
 * One file as the repository's default branch holds it on the forge, by
 * its repository-relative path; `null` when the branch has no such file.
 */
export async function defaultBranchFile(
  repo: ForgeRepo,
  path: string,
): Promise<Outcome<string | null, "unreadable">> {
  const where = `${path} on ${repo.slug}@${repo.defaultBranch}`;
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const r = await ghCall(
    [
      "api",
      `repos/${repo.slug}/contents/${encoded}?ref=${encodeURIComponent(repo.defaultBranch)}`,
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
