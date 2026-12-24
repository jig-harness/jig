/**
 * The repository as the site reads it, in two versions. What a person installs
 * or adopts by version (`plugin/`, `modules/`, `profiles/`) is read as the
 * version the site's install command gives, from the tag that the `stable`
 * channel carries. Every other file is read from the checkout being built,
 * since it describes Jig's development, the hub or the site itself.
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
import { readChannel } from "../../../tools/plugin/channel.ts";
import { parseGlossary } from "./glossary.ts";
import { anchorsOf } from "./source.ts";

/** The folders that are read as the installable version. */
const VERSIONED = ["plugin", "modules", "profiles"] as const;

/** The channel the README's install commands name. */
const CHANNEL_REF = "refs/remotes/origin/stable";

/** Names another tag to build the site for, `v0.442.6`. */
export const VERSION_VARIABLE = "JIG_SITE_VERSION";

/** How long unpacking a version may take. */
const UNPACK_TIMEOUT_MS = 60_000;

/** What the site's fixed pages and the audit's levels are made from. */
const NEEDED = [
  "plugin/README.md",
  "plugin/CONFIGURATION.md",
  "plugin/EXTENDING.md",
  "plugin/MECHANISMS.md",
  "plugin/protocol/README.md",
  "plugin/protocol/data",
  "plugin/skills/audit/criteria",
  "plugin/skills/audit/profiles.yaml",
  "modules/README.md",
  "profiles/README.md",
];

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

/** The tag to build for: the one asked for, else the one `stable` carries, with the commit it was built from. */
function wanted(
  root: string,
  asked: string | undefined,
): { tag: string; source?: string } {
  if (asked) {
    if (/^v?\d+\.\d+\.\d+$/.test(asked))
      return { tag: `v${asked.replace(/^v/, "")}` };
    throw new ChannelError(
      `${VERSION_VARIABLE} is '${asked}', which is not a version such as v1.2.3`,
    );
  }
  const carried = readChannel(root, CHANNEL_REF).history[0];
  if (carried) return { tag: `v${carried.version}`, source: carried.source };
  throw new ChannelError(
    `The site describes the version people can install, and this clone has no ${CHANNEL_REF} to say which that is. Run: git fetch origin '+refs/heads/stable:${CHANNEL_REF}' --tags. Or name a tag in ${VERSION_VARIABLE}.`,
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
 * The installable version's files, unpacked from its tag below `cache`. A
 * version from before the site's fixed pages had their documents is refused.
 */
export function installableAt(
  root: string,
  cache: string,
  asked: string | undefined,
): Installable {
  const { tag, source } = wanted(root, asked);
  const commit = commitOf(root, tag);
  if (source && source !== commit)
    throw new ChannelError(
      `stable was built from ${source}, and ${tag} in this clone is ${commit}. Run: git fetch --force origin tag ${tag}`,
    );
  const folder = unpack(root, commit, cache);
  const missing = NEEDED.filter((path) => !existsSync(join(folder, path)));
  if (missing.length > 0)
    throw new ChannelError(
      `The site cannot describe ${tag}: that version has no ${missing.join(", ")}. Promote a later version to stable, or name one in ${VERSION_VARIABLE}.`,
    );
  return { version: tag.slice(1), tag, root: folder };
}
