import {
  isProtectedPath,
  protectionGlob,
  protectionRule,
  type ProtectedPathRule,
} from "@jig/protocol/protected-paths";
import type { PublicationPreview } from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { digestOf } from "./proposal.ts";
import type { ChangedFile, gitRepository } from "./git.ts";
import { PublicationProblem } from "./problem.ts";
import type { Prepared, Publication } from "./publications.ts";
import type { PublisherSettings } from "./settings.ts";

/** Fixed approval list: files that can act on a push/checkout or alter gates,
 * plus common checked-in git hook paths and the settings from which an agent
 * runs commands when it opens the checkout. */
const alwaysProtected = [
  new Bun.Glob(".github/**"),
  new Bun.Glob(".config/**"),
  new Bun.Glob("**/CODEOWNERS"),
  new Bun.Glob("**/hooks/**"),
  new Bun.Glob("**/.githooks/**"),
  new Bun.Glob("**/.husky/**"),
  new Bun.Glob("**/.lefthook/**"),
  new Bun.Glob("{lefthook,.lefthook}{,-local}.{yml,yaml,toml,json,jsonc}"),
  new Bun.Glob(".pre-commit-config.yaml"),
  new Bun.Glob("**/.claude/{settings,settings.local}.json"),
  new Bun.Glob("**/.codex/{config.toml,hooks.json}"),
  new Bun.Glob("**/.mcp.json"),
  new Bun.Glob("**/action.{yml,yaml}"),
  new Bun.Glob(".gitmodules"),
];

/** Known keys under `pull_requests` in `.config/jig.yaml`; unknown keys fail
 * closed so a misspelling like `pubish` never falls back to unguarded. */
export const PULL_REQUEST_KEYS = [
  "publish",
  "merge",
  "stacking",
  "max_stack_depth",
  "open_as",
  "mark_ready",
  "branch_name",
  "issue_link",
  "size_budget",
  "labels",
  "labels_from_issue",
  "reviewers_from_issue",
  "title_format",
  "title_pattern",
  "base_rules",
  "commit_prefix",
  "instructions",
  "trusted_automation",
] as const;

const KNOWN_PULL_REQUEST_KEYS: ReadonlySet<string> = new Set(PULL_REQUEST_KEYS);
const MAX_BRACE_DEPTH = 16;

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function validCharClass(pattern: string, open: number): number {
  const invert = pattern[open + 1] === "!" || pattern[open + 1] === "^";
  const start = invert ? open + 2 : open + 1;
  const close = pattern.indexOf("]", start);
  if (close <= start) return -1;
  const body = pattern.slice(start, close);
  for (let i = 0; i + 2 < body.length; i++) {
    if (body[i + 1] !== "-") continue;
    if (body.charCodeAt(i) > body.charCodeAt(i + 2)) return -1;
    i += 2;
  }
  return close;
}

function validGlobText(pattern: unknown): pattern is string {
  return (
    typeof pattern === "string" &&
    pattern.trim() !== "" &&
    pattern.length <= 512 &&
    pattern.isWellFormed() &&
    !/[\p{C}\uFFFD]/u.test(pattern)
  );
}

function stepBrace(ch: string, braces: number): number {
  if (ch === "{") return braces + 1 > MAX_BRACE_DEPTH ? -1 : braces + 1;
  return ch === "}" ? braces - 1 : braces;
}

/** Whether `pattern` is a well-formed glob string that will not silently fail
 * open when compiled by `Bun.Glob`. */
function validGlob(pattern: unknown): pattern is string {
  if (!validGlobText(pattern)) return false;
  let braces = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] ?? "";
    if (ch === "[") {
      const close = validCharClass(pattern, i);
      if (close < 0) return false;
      i = close;
      continue;
    }
    braces = stepBrace(ch, braces);
    if (braces < 0) return false;
  }
  return braces === 0;
}

function parsePatterns(patterns: unknown): ProtectedPathRule[] | undefined {
  if (patterns === undefined) return [];
  if (
    !Array.isArray(patterns) ||
    patterns.length > 128 ||
    !patterns.every(
      (pattern) =>
        validGlobText(pattern) &&
        !pattern.startsWith("!!") &&
        validGlob(protectionGlob(pattern)),
    )
  )
    return undefined;
  return patterns.map((pattern) =>
    protectionRule(pattern, (text) => {
      const glob = new Bun.Glob(text);
      return (path) => glob.match(path);
    }),
  );
}

function configuredProtection(text: string | undefined) {
  if (text === undefined || text.length > 65_536) return undefined;
  try {
    const config = Bun.YAML.parse(text);
    if (!isMapping(config)) return undefined;
    if (config.pull_requests === undefined) return [];
    if (
      !isMapping(config.pull_requests) ||
      !Object.keys(config.pull_requests).every((key) =>
        KNOWN_PULL_REQUEST_KEYS.has(key),
      )
    )
      return undefined;
    const { publish } = config.pull_requests;
    if (publish === undefined) return [];
    if (
      !isMapping(publish) ||
      !Object.keys(publish).every((key) => key === "protected_paths")
    )
      return undefined;
    return parsePatterns(publish.protected_paths);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** The paths that a person must approve before they are published: the fixed
 * list of files that can act on a push alone, plus any globs in
 * `pull_requests.publish.protected_paths` on the base branch. When that key is
 * absent from a readable `.config/jig.yaml`, only the fixed list applies.
 * Without a readable policy on the base branch every path is protected: an
 * unknown policy can never make a file less protected. A link or submodule can
 * bring any files to its path, so it is always protected. */
export function protectedPaths(
  files: readonly Pick<ChangedFile, "path" | "link">[],
  config: string | undefined,
): string[] {
  const settings = configuredProtection(config);
  return files
    .filter(
      ({ path, link }) =>
        settings === undefined ||
        link ||
        isProtectedPath(
          path,
          alwaysProtected.some((glob) => glob.match(path)),
          true,
          settings,
        ),
    )
    .map(({ path }) => path);
}

/** Merge two file lists by path, keeping any link mark from either side. */
export function combineFiles(
  primary: readonly ChangedFile[],
  extra: readonly ChangedFile[],
): ChangedFile[] {
  const combined = new Map(primary.map((file) => [file.path, file]));
  for (const file of extra) {
    const existing = combined.get(file.path);
    if (!existing) combined.set(file.path, file);
    else if (file.link && !existing.link)
      combined.set(file.path, { ...existing, link: true });
  }
  return [...combined.values()];
}

/** The files that a result itself changes. What a conflict round only takes
 * over from the base branch is there already, so it needs nobody's approval. */
export async function ownFiles(
  git: Pick<ReturnType<typeof gitRepository>, "joinedFiles">,
  { baseSha, commit, files }: Pick<Prepared, "baseSha" | "commit" | "files">,
  merges: string | undefined,
): Promise<readonly ChangedFile[]> {
  return merges
    ? combineFiles(files, await git.joinedFiles(baseSha, merges, commit))
    : files;
}

/** Nobody approved a result prepared with no protected file, so its merge
 * target, as it is right before the write, may protect none of them either. A
 * base that cannot be fetched is asked again. */
export async function requireUnguarded(
  git: ReturnType<typeof gitRepository>,
  prepared: Prepared,
): Promise<void> {
  const { baseBranch, baseSha, round } = prepared;
  if (round) {
    if (round.comparisonBaseSha)
      await git.prepare(baseBranch, round.comparisonBaseSha);
    else await git.fetchBase(baseBranch);
  } else {
    await git.prepare(baseBranch, baseSha);
  }
  const own = await ownFiles(git, prepared, round?.merges);
  if (protectedPaths(own, await git.publicationPolicy()).length > 0)
    throw new PublicationProblem(
      "person",
      "The base branch protects a changed file since the proposal was prepared",
    );
}

export function previewOf(
  {
    commit,
    title,
    body,
    files,
  }: Pick<Prepared, "commit" | "title" | "body" | "files">,
  config: string | undefined,
  diff: string | undefined,
  round?: PublicationPreview["round"],
  own: readonly ChangedFile[] = files,
): PublicationPreview | undefined {
  const paths = files.map(({ path }) => path).sort();
  if (
    title.length > 256 ||
    body.length > 8192 ||
    // Half a surrogate pair has no stable bytes, so the Hub takes no such text.
    !title.isWellFormed() ||
    !body.isWellFormed() ||
    (!round && paths.length === 0) ||
    (round &&
      !round.replies.every(
        // The worker can write 16,384 characters, plus the publisher's marker.
        ({ body }) => body.length <= 16_448 && body.isWellFormed(),
      )) ||
    paths.length > 50 ||
    paths.some((path) => path.length > 512 || /[\p{C}\uFFFD]/u.test(path))
  )
    return undefined;
  const protectedFiles = protectedPaths(own, config).sort();
  const material = {
    commit,
    title,
    body,
    files: paths,
    protectedFiles,
    ...(round ? { round } : {}),
    ...(diff !== undefined && diff.length <= 24_576 && !diff.includes("\uFFFD")
      ? { diff }
      : {}),
  };
  if (round && Buffer.byteLength(JSON.stringify(material)) > 128 * 1024)
    return undefined;
  return { ...material, digest: digestOf(publicationPreviewBytes(material)) };
}

/** Record a prepared result with its protected paths and, when waiting on the
 * dashboard, its diff-less preview. */
export function prepareGuarded(
  publication: Publication,
  settings: Pick<PublisherSettings, "approval" | "dashboardApproval">,
  content: Omit<Prepared, "id" | "version">,
  config: string | undefined,
): Prepared {
  if (!settings.approval) return publication.prepare(content);
  const protectedFiles = protectedPaths(content.files, config).sort();
  const guarded = { ...content, protectedFiles };
  if (!settings.dashboardApproval || protectedFiles.length === 0)
    return publication.prepare(guarded);
  const preview = previewOf(content, config, undefined);
  return publication.prepare({ ...guarded, ...(preview ? { preview } : {}) });
}
