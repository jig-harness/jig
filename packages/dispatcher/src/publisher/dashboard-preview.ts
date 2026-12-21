import type { PublicationPreview } from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { digestOf } from "./proposal.ts";
import type { ChangedFile, gitRepository } from "./git.ts";
import { PublicationProblem } from "./problem.ts";
import type { Prepared, Publication } from "./publications.ts";
import type { PublisherSettings } from "./settings.ts";

const alwaysProtected = [
  new Bun.Glob(".github/**"),
  new Bun.Glob(".config/**"),
  new Bun.Glob("**/CODEOWNERS"),
  new Bun.Glob("**/hooks/**"),
];

function configuredProtection(text: string | undefined) {
  if (text === undefined || text.length > 65_536) return undefined;
  try {
    const config = Bun.YAML.parse(text) as {
      pull_requests?: { merge?: { protected_paths?: unknown } };
    } | null;
    const patterns = config?.pull_requests?.merge?.protected_paths;
    if (
      !Array.isArray(patterns) ||
      patterns.length > 128 ||
      !patterns.every(
        (pattern) => typeof pattern === "string" && pattern.length <= 512,
      )
    )
      return undefined;
    return patterns.map((pattern: string) => new Bun.Glob(pattern));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** The paths that a person must approve before they are published. Without a
 * readable policy on the base branch every path is one: an unknown policy can
 * never make a file less protected. A link or submodule can bring any files to
 * its path, so it is always one. */
export function protectedPaths(
  files: readonly Pick<ChangedFile, "path" | "link">[],
  config: string | undefined,
): string[] {
  const settings = configuredProtection(config);
  const globs = [...alwaysProtected, ...(settings ?? [])];
  return files
    .filter(
      ({ path, link }) =>
        settings === undefined ||
        link ||
        globs.some((glob) => glob.match(path)),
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
