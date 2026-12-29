/**
 * The repository as the site reads it. A plain build reads every file from the
 * checkout, so a pull request's checks never depend on what is released. The
 * published site reads what a person installs or adopts by version
 * (`plugin/`, `modules/`, `profiles/`) from the tag that the `stable` channel
 * carries, the version its install command gives. Every other file is the
 * checkout's there too, since it describes Jig's development, the hub or the
 * site itself.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import {
  ChannelError,
  git,
  runChecked,
} from "../../../tools/plugin/artifact.ts";
import { compareVersions, readChannel } from "../../../tools/plugin/channel.ts";
import { parseGlossary } from "./glossary.ts";
import { anchorsOf } from "./source.ts";

/** The folders that are read as the installable version. */
const VERSIONED = ["plugin", "modules", "profiles"] as const;

/** The channel the README's install commands name. */
const CHANNEL_REF = "refs/remotes/origin/stable";

/**
 * Says which version a build describes: `stable` for the one the channel
 * carries, `oldest` for OLDEST, or a tag such as `v1.2.3`. Unset, it is the
 * checkout.
 */
export const VERSION_VARIABLE = "JIG_SITE_VERSION";

/**
 * The oldest version the site can describe. The gates build the site for it
 * when a change touches the site, and a deployment refuses an older one.
 * Raise it when a page or a parser stops fitting that version, once `stable`
 * carries a later one.
 */
export const OLDEST = "0.442.6";

/** How long unpacking a version may take. */
const UNPACK_TIMEOUT_MS = 60_000;

/** The version a reader can install, and its files. */
export interface Installable {
  version: string;
  /** Its tag, which is also what a link to its source names on GitHub. */
  tag: string;
  /** The folder that holds its `plugin/`, `modules/` and `profiles/`. */
  root: string;
}

export interface Repository {
  /** The checkout being built. */
  root: string;
  /** Without one, every file is the checkout's. */
  installable?: Installable;
}

const isVersioned = (path: string): boolean =>
  VERSIONED.some((folder) => path === folder || path.startsWith(`${folder}/`));

/** The folder a repository path is read below. */
const rootOf = (repo: Repository, path: string): string =>
  repo.installable && isVersioned(path) ? repo.installable.root : repo.root;

/** The branch or tag on GitHub that holds a path as the site reads it. */
export const refOf = (repo: Repository, path: string): string =>
  repo.installable && isVersioned(path) ? repo.installable.tag : "main";

export const fileOf = (repo: Repository, path: string): string =>
  join(rootOf(repo, path), path);

/** The repository path of a file on disk, in either version. */
export function pathOf(repo: Repository, file: string): string {
  const inside = [repo.installable?.root, repo.root]
    .filter((root) => root !== undefined)
    .map((root) => relative(root, file))
    .find((path) => !path.startsWith(".."));
  return (inside ?? relative(repo.root, file)).split(sep).join("/");
}

const isFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Whether a link written against `ref` finds its document and heading in the
 * version the site shows. Only a link from one version into the other can
 * miss: within a version the build's own link check holds.
 */
export function linkLands(repo: Repository) {
  const known = new Map<string, Set<string>>();
  return (path: string, anchor: string, ref: string): boolean => {
    if (refOf(repo, path) === ref) return true;
    const bare = path.replace(/\/$/, "");
    const file = [bare, `${bare}/README.md`, `${bare}/SKILL.md`]
      .map((p) => fileOf(repo, p))
      .find(isFile);
    if (!file) return false;
    if (!anchor) return true;
    let anchors = known.get(file);
    if (!anchors) {
      const text = readFileSync(file, "utf8");
      anchors = anchorsOf(text);
      if (bare === "GLOSSARY.md")
        for (const entry of parseGlossary(text)) anchors.add(entry.anchor);
      known.set(file, anchors);
    }
    return anchors.has(anchor);
  };
}

/** The tag a build is asked for; for `stable`, with the commit the channel was built from. */
function wanted(root: string, asked: string): { tag: string; source?: string } {
  if (asked === "oldest") return { tag: `v${OLDEST}` };
  if (asked === "stable") {
    const carried = readChannel(root, CHANNEL_REF).history[0];
    if (carried) return { tag: `v${carried.version}`, source: carried.source };
    throw new ChannelError(
      `This clone has no ${CHANNEL_REF} to say which version stable carries. Run: git fetch origin '+refs/heads/stable:${CHANNEL_REF}' --tags`,
    );
  }
  if (/^v?\d+\.\d+\.\d+$/.test(asked))
    return { tag: `v${asked.replace(/^v/, "")}` };
  throw new ChannelError(
    `${VERSION_VARIABLE} is '${asked}', which is not stable, oldest or a version such as v1.2.3`,
  );
}

function commitOf(root: string, tag: string): string {
  try {
    return git(root, [
      "rev-parse",
      "--verify",
      "-q",
      `refs/tags/${tag}^{commit}`,
    ]).trim();
  } catch (cause) {
    throw new ChannelError(
      `The site describes ${tag}, and this clone does not have that tag. Run: git fetch origin tag ${tag}`,
      { cause },
    );
  }
}

/** The versioned folders of a commit, unpacked once below `cache`. */
function unpack(root: string, commit: string, cache: string): string {
  const folder = join(cache, commit);
  if (existsSync(folder)) return folder;
  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(join(cache, "unpacking-"));
  try {
    const archive = join(work, "files.tar");
    runChecked(
      "git",
      ["-C", root, "archive", "-o", archive, commit, "--", ...VERSIONED],
      { timeout: UNPACK_TIMEOUT_MS },
    );
    const files = join(work, "files");
    mkdirSync(files);
    runChecked("tar", ["-xf", archive, "-C", files], {
      timeout: UNPACK_TIMEOUT_MS,
    });
    renameSync(files, folder);
  } catch (error) {
    // Another build may have unpacked the same commit in the meantime.
    if (!existsSync(folder)) throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return folder;
}

/**
 * The files of the version a build is asked to describe, unpacked from its
 * tag below `cache`; nothing when it is asked for none and describes the
 * checkout. A version before OLDEST is refused.
 */
export function installableAt(
  root: string,
  cache: string,
  asked: string | undefined,
): Installable | undefined {
  if (!asked) return undefined;
  const { tag, source } = wanted(root, asked);
  const version = tag.slice(1);
  if (compareVersions(version, OLDEST) < 0)
    throw new ChannelError(
      `The site cannot describe ${tag}: the oldest version it supports is v${OLDEST} (OLDEST in website/src/lib/repository.ts). Nothing is published until stable carries that version or a later one.`,
    );
  const commit = commitOf(root, tag);
  if (source && source !== commit)
    throw new ChannelError(
      `stable was built from ${source}, and ${tag} in this clone is ${commit}. Run: git fetch --force origin tag ${tag}`,
    );
  return { version, tag, root: unpack(root, commit, cache) };
}
