import type { PublicationPreview } from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { digestOf } from "./proposal.ts";
import type { gitRepository } from "./git.ts";
import { PublicationProblem, Unanswered } from "./problem.ts";
import type { Prepared } from "./publications.ts";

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
 * never make a file less protected. */
export function protectedPaths(
  paths: readonly string[],
  config: string | undefined,
): string[] {
  const settings = configuredProtection(config);
  if (settings === undefined) return [...paths];
  // A link or submodule at a path stands for the files under it: a link named
  // `.github` brings the workflows of the directory it points to.
  return paths.filter((path) =>
    [...alwaysProtected, ...settings].some(
      (glob) => glob.match(path) || glob.match(`${path}/file`),
    ),
  );
}

/** Why a pickup prepared with no protected file may not be pushed unasked:
 * its base branch, as it is right before the push, protects one of them, or
 * cannot be read. Nobody approved that. */
export async function unguardedRefusal(
  git: ReturnType<typeof gitRepository>,
  { baseBranch, baseSha, files }: Prepared,
): Promise<string | undefined> {
  try {
    await git.prepare(baseBranch, baseSha);
    const paths = files.map(({ path }) => path);
    if (protectedPaths(paths, await git.publicationPolicy()).length === 0)
      return undefined;
  } catch (error) {
    if (!(error instanceof PublicationProblem || error instanceof Unanswered))
      throw error;
    return error.message;
  }
  return "The base branch protects a changed file since the proposal was prepared";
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
  const protectedFiles = protectedPaths(paths, config);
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
