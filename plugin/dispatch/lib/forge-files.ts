/** The files a pull request changes, as the forge lists them page by page. */
import {
  failedBy,
  outboundFailure,
  outboundOf,
} from "../../shared/outbound/failure.ts";
import { ok, type Outcome } from "../../shared/outcome.ts";
import { field } from "./forge.ts";
import { ghJson } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import {
  ended,
  passedRead,
  secondsLeft,
  type TickBound,
} from "./sources/bounded.ts";

/** The files one page of a pull request's file listing holds. */
const FILES_PAGE = 100;

/** The most files the forge lists for one pull request: a listing that reaches it is cut short. */
const FILES_LIMIT = 3000;

/**
 * Every file a pull request changes, as the forge lists them, read page by
 * page; a renamed file counts under both its names. Unreadable when a
 * page does not read, or when the pull request changes as many files as the
 * forge lists at most: a list read in part would place it in too few areas.
 */
export async function pullRequestFiles(
  slug: string,
  pr: number,
  bound?: TickBound,
): Promise<Outcome<string[], "unreadable">> {
  const files: string[] = [];
  for (let page = 1; ; page++) {
    if (ended(bound)) return passedRead(`PR #${pr}'s file listing`);
    const read = await ghJson(
      [
        "api",
        `repos/${slug}/pulls/${pr}/files?per_page=${FILES_PAGE}&page=${page}`,
      ],
      `PR #${pr}'s file listing`,
      undefined,
      secondsLeft(bound),
    );
    if (!read.ok)
      return outboundOf(read.failure) === null
        ? invalidFiles(read.failure.reason, read.failure.cause)
        : read;
    const listed = pageFileNames(read.value, pr);
    if (!listed.ok) return listed;
    files.push(...listed.value.names);
    if (listed.value.count < FILES_PAGE) return ok(files);
    if (page * FILES_PAGE >= FILES_LIMIT)
      return invalidFiles(
        `PR #${pr} changes ${FILES_LIMIT} or more files, more than the forge lists`,
      );
  }
}

function invalidFiles(
  reason: string,
  cause?: unknown,
): Outcome<never, "unreadable"> {
  return failedBy("unreadable", outboundFailure("invalid", reason, { cause }));
}

/** The names one page of a file listing holds, and how many files it listed. */
function pageFileNames(
  out: unknown,
  pr: number,
): Outcome<{ names: string[]; count: number }, "unreadable"> {
  if (!Array.isArray(out))
    return invalidFiles(`PR #${pr}'s file listing is not a list`);
  if (out.length > FILES_PAGE)
    return invalidFiles(`PR #${pr}'s file listing exceeds its page size`);
  const names: string[] = [];
  for (const f of out) {
    const one = fileNames(f);
    if (one === null)
      return invalidFiles(`PR #${pr}'s file listing is unreadable`);
    names.push(...one);
  }
  return ok({ names, count: out.length });
}

/** One listed file's names: its path, and the path it was renamed from; `null` when it does not read. */
function fileNames(f: unknown): string[] | null {
  const name = field(f, "filename");
  if (typeof name !== "string" || name === "") return null;
  const before = field(f, "previous_filename");
  return typeof before === "string" && before !== "" ? [name, before] : [name];
}
