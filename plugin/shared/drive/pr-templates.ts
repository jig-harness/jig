/**
 * Pull-request template discovery and pull-request instructions path validation,
 * shared by the plugin (`do-item`) and the hosted Hub's worker harness so both
 * follow the exact same rules and bounds.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { swallow } from "../errors.ts";
import { failed, ok, type Outcome } from "../outcome.ts";

/** Directories where GitHub looks for pull-request templates, in order. */
export const PR_TEMPLATE_DIRS = ["", ".github", "docs"] as const;

/** Maximum size in bytes of a single pull-request template or instructions file. */
export const PR_GUIDANCE_MAX_BYTES = 32 * 1024;

/** Maximum total size in bytes across all discovered pull-request templates. */
export const PR_TEMPLATES_TOTAL_MAX_BYTES = 48 * 1024;

/** Maximum number of pull-request templates loaded from a repository. */
export const PR_TEMPLATES_MAX_COUNT = 20;

export const ISSUE_LINKS = ["closes", "refs", "none"] as const;
export type IssueLink = (typeof ISSUE_LINKS)[number];

export const TITLE_FORMATS = ["conventional", "free", "pattern"] as const;
export type TitleFormat = (typeof TITLE_FORMATS)[number];

/** The line that links the pull request to its issue, or `null` for `none`. */
export function issueLinkLine(link: IssueLink, key: string): string | null {
  if (link === "closes") return `Closes ${key}`;
  if (link === "refs") return `Refs ${key}`;
  return null;
}

/** One entry of a directory listing: symbolic links and other non-regular entries are `"other"`. */
export interface TemplateDirEntry {
  readonly name: string;
  readonly kind: "file" | "dir" | "other";
}

/** Told of each path that would be a template or hold one, but is a symbolic link or a submodule. */
type OnRefused = (reason: string) => void;

const refusedEntry = (rel: string): string =>
  `${rel}: a symbolic link or submodule is not read`;

const MAX_REASONS = 10;
const MAX_REASON_CHARS = 300;

/** At most ten reasons of bounded length, then how many more there were: a folder of thousands of files is no reason for thousands of log lines. */
export function boundedReasons(reasons: readonly string[]): string[] {
  const shown = reasons
    .slice(0, MAX_REASONS)
    .map((reason) =>
      reason.length > MAX_REASON_CHARS
        ? `${reason.slice(0, MAX_REASON_CHARS)}…`
        : reason,
    );
  return reasons.length > MAX_REASONS
    ? [...shown, `and ${reasons.length - MAX_REASONS} more`]
    : shown;
}

const byCodeUnit = (a: TemplateDirEntry, b: TemplateDirEntry): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

function collectSubdirTemplates(
  rel: string,
  subEntries: readonly TemplateDirEntry[] | null,
  onRefused?: OnRefused,
): string[] {
  if (subEntries === null) return [];
  const found: string[] = [];
  for (const file of [...subEntries].sort(byCodeUnit)) {
    if (!/\.(md|txt)$/i.test(file.name)) continue;
    if (file.kind === "file") found.push(`${rel}/${file.name}`);
    else if (file.kind === "other")
      onRefused?.(refusedEntry(`${rel}/${file.name}`));
  }
  return found;
}

/** Whether a link or submodule at `rel` stands where a template, its folder or the folder above it belongs. */
const inTemplatePlace = (rel: string, lower: string): boolean =>
  /^pull_request_template(\.(md|txt))?$/.test(lower) ||
  (PR_TEMPLATE_DIRS as readonly string[]).includes(rel);

function collectDirTemplates(
  dir: string,
  entries: readonly TemplateDirEntry[],
  listDir: (dir: string) => readonly TemplateDirEntry[] | null,
  onRefused?: OnRefused,
): string[] {
  const found: string[] = [];
  for (const { name, kind } of [...entries].sort(byCodeUnit)) {
    const lower = name.toLowerCase();
    const rel = dir === "" ? name : `${dir}/${name}`;
    if (kind === "other" && inTemplatePlace(rel, lower))
      onRefused?.(refusedEntry(rel));
    else if (kind === "file" && /^pull_request_template\.(md|txt)$/.test(lower))
      found.push(rel);
    else if (kind === "dir" && lower === "pull_request_template")
      found.push(...collectSubdirTemplates(rel, listDir(rel), onRefused));
  }
  return found;
}

/**
 * The pull-request templates GitHub would offer, as repository-relative
 * paths: `pull_request_template.md` (or `.txt`, any letter case) in the root,
 * `.github/` or `docs/`, and every regular `.md` or `.txt` file in a
 * `PULL_REQUEST_TEMPLATE/` directory there. Symbolic links (`kind: "other"`)
 * and submodules are refused, and `onRefused` hears of each.
 */
export function discoverPrTemplates(
  listDir: (dir: string) => readonly TemplateDirEntry[] | null,
  onRefused?: OnRefused,
): string[] {
  const found: string[] = [];
  for (const dir of PR_TEMPLATE_DIRS) {
    const entries = listDir(dir);
    if (entries !== null)
      found.push(...collectDirTemplates(dir, entries, listDir, onRefused));
  }
  return found;
}

/** Whether every segment of `rel` below `root` is a real directory, not a symbolic link. */
function isRealDirectory(root: string, rel: string): boolean {
  let current = root;
  for (const segment of rel.split("/").filter(Boolean)) {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory())
      return false;
  }
  return true;
}

/** Lists one repository directory without following symbolic links. */
function listFilesystemDir(
  root: string,
  dir: string,
): TemplateDirEntry[] | null {
  if (dir !== "" && !isRealDirectory(root, dir)) return null;
  const abs = join(root, dir);
  let names: string[];
  try {
    names = readdirSync(abs);
  } catch (err) {
    swallow(err, "template directory does not exist or cannot be read");
    return null;
  }
  const entries: TemplateDirEntry[] = [];
  for (const name of names) {
    const stat = lstatSync(join(abs, name), { throwIfNoEntry: false });
    const kind =
      stat === undefined || stat.isSymbolicLink()
        ? "other"
        : stat.isFile()
          ? "file"
          : stat.isDirectory()
            ? "dir"
            : "other";
    entries.push({ name, kind });
  }
  return entries;
}

/**
 * The pull-request templates in a checked-out directory `root`, using the
 * shared discovery rule and refusing symbolic links.
 */
export function findPrTemplates(root: string): string[] {
  return discoverPrTemplates((dir) => listFilesystemDir(root, dir));
}

/** Pattern that matches valid `pull_requests.instructions` values in schema checks. */
export const PR_INSTRUCTIONS_PATH_PATTERN =
  "^(?!\\s)(?!.*\\s$)(?![~/\\\\])(?![A-Za-z]:)(?!\\.(?:[\\\\/]\\.)*$)(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$))(?!.*[\\\\/]$)[^\\x00-\\x1f\\x7f-\\x9f]+$";

/**
 * `pull_requests.instructions`: a repository-relative regular file path,
 * shaped like `followup.arms[].instructions`, or why it is refused.
 */
export function parsePrInstructionsPath(
  raw: unknown,
  label = "pull_requests.instructions",
): Outcome<string | null, "invalid"> {
  if (raw === undefined || raw === null) return ok(null);
  if (typeof raw !== "string" || raw.trim() === "")
    return failed("invalid", `${label} must be nonempty text`);
  if (/^\s|\s$/.test(raw))
    return failed(
      "invalid",
      `${label} must not have leading or trailing whitespace`,
    );
  if (/\p{Cc}/u.test(raw))
    return failed("invalid", `${label} must be a single-line path`);
  const slashed = raw.replace(/\\/g, "/");
  if (
    slashed.startsWith("/") ||
    slashed.startsWith("~") ||
    /^[A-Za-z]:/.test(slashed) ||
    slashed.endsWith("/") ||
    slashed.split("/").includes("..")
  )
    return failed(
      "invalid",
      `${label} must be a path inside the repository, from its root`,
    );
  const normalized = posix.normalize(slashed).replace(/^\.\//, "");
  if (
    normalized === "" ||
    normalized === "." ||
    normalized.startsWith("/") ||
    normalized === ".." ||
    normalized.startsWith("../")
  )
    return failed(
      "invalid",
      `${label} must be a path inside the repository, from its root`,
    );
  return ok(normalized);
}
