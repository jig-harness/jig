import type { PublicationPreview } from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { digestOf } from "./proposal.ts";
import type { ChangedFile, gitRepository } from "./git.ts";
import { PublicationProblem } from "./problem.ts";
import type { Prepared } from "./publications.ts";

/** Files that can run code or alter a gate on a branch push alone. */
const alwaysProtected = [
  new Bun.Glob(".github/**"),
  new Bun.Glob(".config/**"),
  new Bun.Glob("**/CODEOWNERS"),
  new Bun.Glob("**/hooks/**"),
  new Bun.Glob("**/.githooks/**"),
  new Bun.Glob("**/.husky/**"),
  new Bun.Glob("**/.lefthook/**"),
  new Bun.Glob("lefthook.{yml,yaml}"),
  new Bun.Glob(".lefthook.{yml,yaml}"),
  new Bun.Glob(".pre-commit-config.yaml"),
  new Bun.Glob("**/action.{yml,yaml}"),
  new Bun.Glob(".gitmodules"),
];

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parsePatterns(patterns: unknown): Bun.Glob[] | undefined {
  if (patterns === undefined) return [];
  if (
    !Array.isArray(patterns) ||
    patterns.length > 128 ||
    !patterns.every(
      (pattern) =>
        typeof pattern === "string" &&
        pattern.trim() !== "" &&
        pattern.length <= 512,
    )
  )
    return undefined;
  return patterns.map((pattern: string) => new Bun.Glob(pattern));
}

function configuredProtection(text: string | undefined) {
  if (text === undefined || text.length > 65_536) return undefined;
  try {
    const config = Bun.YAML.parse(text);
    if (!isMapping(config)) return undefined;
    if (config.pull_requests === undefined) return [];
    if (!isMapping(config.pull_requests)) return undefined;
    if (config.pull_requests.publish === undefined) return [];
    if (!isMapping(config.pull_requests.publish)) return undefined;
    return parsePatterns(config.pull_requests.publish.protected_paths);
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

/** Nobody approved a pickup prepared with no protected file, so its base
 * branch, as it is right before the push, may protect none of them either. A
 * base that cannot be fetched is asked again. */
export async function requireUnguarded(
  git: ReturnType<typeof gitRepository>,
  { baseBranch, baseSha, files }: Prepared,
): Promise<void> {
  await git.prepare(baseBranch, baseSha);
  if (protectedPaths(files, await git.publicationPolicy()).length > 0)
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
  const protectedFiles = protectedPaths(files, config).sort();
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
