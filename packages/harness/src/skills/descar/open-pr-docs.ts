#!/usr/bin/env bun
/**
 * List the documents that other open pull requests change, so a de-scarring
 * pass leaves them alone: editing a document another pull request is
 * rewriting creates merge conflicts and review noise.
 *
 * Usage: bun open-pr-docs.ts [--docs-dir <dir>]
 *   Run from the repository root. Prints one path per line (paths under the
 *   docs root, default `docs`), and a summary on stderr.
 *
 * Exit codes: 0 the census is complete (an empty list means no other open
 * pull request touches the docs); 2 the census could not be taken.
 *
 * It fails closed. An empty list must mean "nothing to exclude", never "the
 * query failed", so every failure aborts instead of narrowing the pass:
 *
 * - Every `gh` call is bounded (30 s) so a stalled request cannot hang the
 *   pass. The calls only read, so a synchronous child with a timeout is
 *   enough here.
 * - The current pull request is recognised by number, not branch name: a
 *   fork's pull request can carry the same branch name. With no current
 *   branch (detached HEAD) the number is unknown and every open pull request
 *   counts as another one: safe by over-exclusion.
 * - A branch with no pull request yet is normal. `gh` reports it with the
 *   message "no pull requests found for branch"; only that message means "no
 *   current pull request". Any other failure (authentication, network)
 *   aborts, because treating it as "no current pull request" would exclude
 *   the current pull request's own documents.
 * - `gh pr list` returns at most 100 files per pull request whatever
 *   `--limit` says. For another pull request that changes more, the full list
 *   is read page by page from `repos/{owner}/{repo}/pulls/{number}/files`, in
 *   the repository the pull request's own address names. GitHub lists at most
 *   3,000 files there: a list that stays shorter than the file count aborts
 *   the census rather than scoping against it. So does a pull request whose
 *   head, base branch, base commit or file count differs once its pages are
 *   read: a file can move between pages unseen. Reading the base commit needs
 *   Contents read; when GitHub refuses it (403 or 404) the pass goes on with
 *   the pull request's own head, base name and file count, and says on stderr
 *   that the base could not be checked and which right allows it. The
 *   current pull request is removed first, so its size never matters.
 * - `gh pr list` returns at most `--limit` pull requests. A list that reaches
 *   the limit may have left some out, so it aborts the census instead of
 *   reporting documents as safe that an omitted pull request changes.
 * - Every entry of that list is checked (an integer number, a non-negative
 *   integer file count, string paths) before it is trusted: a malformed but
 *   parseable entry would otherwise pass the truncation check by accident.
 * - `gh` reports paths relative to the repository root with forward slashes,
 *   so the docs root is normalized to that form (`./docs`, `docs/`, an
 *   absolute path inside the repository and `docs\sub` all work; `.` means
 *   the whole repository). A root outside the repository aborts, because it
 *   could only ever match nothing.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type Runner = (
  command: string,
  args: string[],
  timeoutMs?: number,
) => RunResult;

const CALL_TIMEOUT_MS = 30_000;
/** A full file list is up to 30 requests in one `gh` call. */
const PAGED_TIMEOUT_MS = 180_000;
export const PR_LIST_LIMIT = 500;

const run: Runner = (command, args, timeoutMs = CALL_TIMEOUT_MS) => {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.error ? null : result.status,
    stdout: result.stdout ?? "",
    stderr: result.error ? String(result.error.message) : (result.stderr ?? ""),
  };
};

export class CensusError extends Error {}

interface OpenPr {
  number: number;
  changedFiles: number;
  files: { path: string }[];
  url?: unknown;
  headRefOid?: unknown;
  baseRefName?: unknown;
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The docs root as a repository-relative POSIX prefix ending in `/`, or `""`
 * for the whole repository. A relative root resolves against `cwd`.
 */
export function docsPrefix(docsDir: string, top: string, cwd: string): string {
  const root = real(top);
  const dir = real(resolve(real(cwd), docsDir.replace(/\\/g, "/")));
  const rel = relative(root, dir).replace(/\\/g, "/");
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel))
    throw new CensusError(
      `docs root ${docsDir} is outside the repository; aborting rather than matching nothing`,
    );
  return rel === "" ? "" : `${rel}/`;
}

function repoTop(runner: Runner): string {
  const top = runner("git", ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0 || top.stdout.trim() === "")
    throw new CensusError(
      `could not find the repository root: ${top.stderr.trim() || "timed out"}`,
    );
  return top.stdout.trim();
}

function isOpenPr(value: unknown): value is OpenPr {
  if (typeof value !== "object" || value === null) return false;
  const pr = value as Record<string, unknown>;
  return (
    Number.isInteger(pr.number) &&
    Number.isInteger(pr.changedFiles) &&
    (pr.changedFiles as number) >= 0 &&
    Array.isArray(pr.files) &&
    pr.files.every(
      (file: unknown) =>
        typeof file === "object" &&
        file !== null &&
        typeof (file as { path?: unknown }).path === "string",
    )
  );
}

function currentPrNumber(runner: Runner): string {
  const branch = runner("git", ["branch", "--show-current"]);
  if (branch.status !== 0)
    throw new CensusError(
      `could not read the current branch: ${branch.stderr.trim()}`,
    );
  if (branch.stdout.trim() === "") return "";
  const view = runner("gh", [
    "pr",
    "view",
    "--json",
    "number",
    "-q",
    ".number",
  ]);
  if (view.status === 0) return view.stdout.trim();
  if (view.stderr.includes("no pull requests found for branch")) return "";
  throw new CensusError(
    `could not resolve the current pull request (${view.stderr.trim() || "timed out"}); aborting rather than counting it as another pull request`,
  );
}

function jsonPath(line: string, number: number): string {
  try {
    const path: unknown = JSON.parse(line);
    if (typeof path === "string") return path;
  } catch {
    // Reported below with the other unreadable lines.
  }
  throw new CensusError(
    `could not parse the full file list of pull request #${number}; aborting rather than scoping against an incomplete census`,
  );
}

/** GitHub withheld the base branch for a missing right. */
const REFUSED = Symbol("refused");

/**
 * The commit the base branch is at; REFUSED when GitHub answers 403 or 404
 * (a Git reference needs Contents read, the file list only Pull requests
 * read; a rate limit is not a refusal); null when it cannot be read.
 */
function baseTip(
  pr: OpenPr,
  runner: Runner,
  host: string,
  repository: string,
): string | typeof REFUSED | null {
  const branch = String(pr.baseRefName)
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  const result = runner("gh", [
    "api",
    "--hostname",
    host,
    `repos/${repository}/git/ref/heads/${branch}`,
    "--jq",
    ".object.sha",
  ]);
  if (result.status === 0) return result.stdout.trim();
  return /\(HTTP 40[34]\)/.test(result.stderr) &&
    !/rate limit/i.test(result.stderr)
    ? REFUSED
    : null;
}

/** The paths of a pull request `gh pr list` cut short, or a CensusError. */
function allFiles(pr: OpenPr, runner: Runner, notes: string[]): string[] {
  const address =
    typeof pr.url === "string"
      ? /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(pr.url)
      : null;
  if (!address)
    throw new CensusError(
      `pull request #${pr.number} carries no usable address to read its full file list from; aborting rather than scoping against an incomplete census`,
    );
  const [, host = "", repository = ""] = address;
  const tip = baseTip(pr, runner, host, repository);
  const result = runner(
    "gh",
    [
      "api",
      "--hostname",
      host,
      "--paginate",
      `repos/${repository}/pulls/${pr.number}/files?per_page=100`,
      "--jq",
      // One JSON string a line: a file name may itself hold a line break.
      ".[].filename | @json",
    ],
    PAGED_TIMEOUT_MS,
  );
  if (result.status !== 0)
    throw new CensusError(
      `could not read the full file list of pull request #${pr.number} (${result.stderr.trim() || "timed out"}); aborting rather than scoping against an incomplete census`,
    );
  const paths = result.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => jsonPath(line, pr.number));
  const named = new Set(paths).size;
  if (named < pr.changedFiles)
    throw new CensusError(
      `pull request #${pr.number}: GitHub listed ${named} of ${pr.changedFiles} changed files; aborting rather than scoping against an incomplete census. GitHub lists at most 3000 files per pull request: merge, close or split a larger one, otherwise run again (it may have changed while it was read)`,
    );
  // Pages are separate requests: a change between them can drop a file while
  // the number of paths still adds up.
  const now = runner("gh", [
    "api",
    "--hostname",
    host,
    `repos/${repository}/pulls/${pr.number}`,
    "--jq",
    "[.head.sha, .base.ref, .changed_files] | @json",
  ]);
  const listed = JSON.stringify([
    pr.headRefOid,
    pr.baseRefName,
    pr.changedFiles,
  ]);
  const changed =
    now.status !== 0 || now.stdout.trim() !== listed || tip === null;
  // A refusal, before or after the pages, leaves the pull request's own answer.
  const again =
    changed || tip === REFUSED ? tip : baseTip(pr, runner, host, repository);
  if (changed || again === null || (again !== REFUSED && again !== tip))
    throw new CensusError(
      `pull request #${pr.number} changed while its file list was read, or could not be read again; aborting rather than scoping against an incomplete census: run again`,
    );
  if (again === REFUSED)
    notes.push(
      `pull request #${pr.number}: GitHub refused to show its base branch ${String(pr.baseRefName)}, so whether it moved while the file list was read could not be checked; its head, base name and file count were the same before and after. Contents read on ${repository} allows that check.`,
    );
  return paths;
}

/** `notes` collects what the census could not check but did not need to stop for. */
export function openPrDocs(
  docsDir: string,
  runner: Runner = run,
  cwd: string = process.cwd(),
  notes: string[] = [],
): string[] {
  const prefix = docsPrefix(docsDir, repoTop(runner), cwd);
  const current = currentPrNumber(runner);
  const list = runner("gh", [
    "pr",
    "list",
    "--state",
    "open",
    "--limit",
    String(PR_LIST_LIMIT),
    "--json",
    "number,changedFiles,files,url,headRefOid,baseRefName",
  ]);
  if (list.status !== 0)
    throw new CensusError(
      `could not list open pull requests (${list.stderr.trim() || "timed out"}); aborting rather than scoping blind`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(list.stdout);
  } catch (error) {
    throw new CensusError(
      `could not parse the open pull request list: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (!Array.isArray(parsed))
    throw new CensusError(
      "could not parse the open pull request list: not a list",
    );
  const malformed = parsed.findIndex((entry) => !isOpenPr(entry));
  if (malformed !== -1)
    throw new CensusError(
      `open pull request list entry ${malformed} is malformed (${JSON.stringify(parsed[malformed])}); aborting rather than scoping against it`,
    );
  const prs = parsed as OpenPr[];
  if (prs.length >= PR_LIST_LIMIT)
    throw new CensusError(
      `gh returned ${prs.length} open pull requests, the most one query asks for (${PR_LIST_LIMIT}); some may be missing, so aborting rather than scoping against an incomplete census`,
    );
  const others = prs.filter(
    (pr) => current === "" || String(pr.number) !== current,
  );
  return [
    ...new Set(
      others.flatMap((pr) =>
        (pr.changedFiles > pr.files.length
          ? allFiles(pr, runner, notes)
          : pr.files.map((file) => file.path)
        ).filter((path) => path.startsWith(prefix)),
      ),
    ),
  ].sort();
}

/** The script as `jig skill` and this file run it: its exit code, with what stopped it already reported. */
export async function command(): Promise<number> {
  const args = process.argv.slice(2);
  let docsDir = "docs";
  if (args[0] === "--docs-dir" && args[1]) docsDir = args[1];
  else if (args.length > 0) {
    console.error("usage: bun open-pr-docs.ts [--docs-dir <dir>]");
    return 2;
  }
  try {
    const notes: string[] = [];
    const paths = openPrDocs(docsDir, run, process.cwd(), notes);
    for (const path of paths) console.log(path);
    for (const note of notes) console.error(`open-pr-docs: ${note}`);
    console.error(
      `open-pr-docs: ${paths.length} document(s) under ${docsDir}/ changed by other open pull requests`,
    );
    return 0;
  } catch (error) {
    console.error(
      `open-pr-docs: ${error instanceof Error ? error.message : error}`,
    );
    return 2;
  }
}

if (import.meta.main) process.exitCode = await command();
