// Scope: reading the Jig configuration carried at a pull request's head commit
// before a local run starts. One governed GraphQL read verifies the repository
// ID, the commit, the `.config` directory and `.config/jig.yaml` entry (so no
// symlink, submodule, case-colliding path or truncated blob slips past), then
// extracts every configured repository and tracker target both in the person's
// layers and from the head file on its own.
import { isAbsolute } from "node:path";
import { OVERLAY_RELPATH } from "../../../../plugin/shared/config-layers.ts";
import type { Environment } from "../agent-env.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { type Fields, fields } from "../shape.ts";
import { configuredTargets, readConfigurationText } from "./configured.ts";
import type { Repository } from "./discovery.ts";
import type { GitHub } from "./github.ts";
import { distinct, type Remote } from "./remotes.ts";

const CONFIG_DIR = ".config";
const CONFIG_FILE = "jig.yaml";
const DIR_MODE = 0o040000;
const FILE_MODES = [0o100644, 0o100755];
const ONLY_REPOSITORY_LAYER: Environment = { JIG_USER_LAYER: "off" };

const HEAD_CONFIG = `query JigPullHeadConfig(
  $owner: String!
  $name: String!
  $commit: GitObjectID!
  $dir: String!
  $file: String!
) {
  repository(owner: $owner, name: $name, followRenames: false) {
    databaseId
    commit: object(oid: $commit) {
      __typename
      ... on Commit {
        oid
        tree {
          entries { name type mode }
        }
      }
    }
    dir: object(expression: $dir) {
      __typename
      ... on Tree {
        entries { name type mode }
      }
    }
    file: object(expression: $file) {
      __typename
      ... on Blob {
        text
        isBinary
        isTruncated
        byteSize
      }
    }
  }
}`;

interface TreeEntry {
  readonly name: string;
  readonly type: string;
  readonly mode: number;
}

const unverified = (where: string, problem: string): Refusal =>
  refuse("authority-unverified", `${where}: ${problem}`);

const fieldsOf = (value: unknown): Fields | undefined => {
  const read = fields(value, "answer");
  return read.ok ? read.value : undefined;
};

/** Parses a GraphQL `Tree.entries` array, or returns undefined if malformed. */
function entriesOf(tree: unknown): readonly TreeEntry[] | undefined {
  const raw = fieldsOf(tree)?.entries;
  if (!Array.isArray(raw)) return undefined;
  const parsed: TreeEntry[] = [];
  for (const item of raw) {
    const row = fieldsOf(item);
    if (
      row === undefined ||
      typeof row.name !== "string" ||
      typeof row.type !== "string" ||
      typeof row.mode !== "number"
    )
      return undefined;
    parsed.push({ name: row.name, type: row.type, mode: row.mode });
  }
  return parsed;
}

/** Finds the unique entry named `exact` (case-insensitively), refusing case collisions. */
function entryNamed(
  entries: readonly TreeEntry[],
  exact: string,
  where: string,
  commit: string,
): Outcome<TreeEntry | undefined> {
  const lower = exact.toLowerCase();
  const matches = entries.filter(({ name }) => name.toLowerCase() === lower);
  if (matches.length === 0) return ok(undefined);
  if (matches.length > 1 || matches[0]?.name !== exact)
    return unverified(
      where,
      `${exact} at commit ${commit} collides in letter case with another entry, so what a worktree reads is unproven`,
    );
  return ok(matches[0]);
}

/** Extracts the exact UTF-8 text of a GraphQL `Blob`, refusing binary, truncated or short reads. */
function blobText(
  value: unknown,
  where: string,
  commit: string,
): Outcome<string> {
  const blob = fieldsOf(value);
  if (blob?.__typename !== "Blob")
    return unverified(
      where,
      `${OVERLAY_RELPATH} at commit ${commit} is not a file`,
    );
  if (blob.isBinary !== false)
    return unverified(
      where,
      `${OVERLAY_RELPATH} at commit ${commit} is binary, not text`,
    );
  if (blob.isTruncated !== false)
    return unverified(
      where,
      `${OVERLAY_RELPATH} at commit ${commit} is too long for GitHub to give whole`,
    );
  if (
    typeof blob.text !== "string" ||
    typeof blob.byteSize !== "number" ||
    new TextEncoder().encode(blob.text).length !== blob.byteSize
  )
    return unverified(
      where,
      `${OVERLAY_RELPATH} at commit ${commit} did not arrive whole`,
    );
  return ok(blob.text);
}

/** Reads `.config/jig.yaml` from the GraphQL `repository` node; `null` when confirmed absent. */
function extractHeadConfig(
  repo: Fields,
  repository: Repository,
  commit: string,
  where: string,
): Outcome<string | null> {
  if (repo.databaseId !== repository.id)
    return unverified(
      where,
      `GitHub did not show commit ${commit} of that repository`,
    );
  const head = fieldsOf(repo.commit);
  if (head?.__typename !== "Commit" || head.oid !== commit)
    return unverified(where, `commit ${commit} could not be read`);
  const rootEntries = entriesOf(head.tree);
  if (rootEntries === undefined)
    return unverified(where, `the tree of commit ${commit} could not be read`);
  const dirEntry = entryNamed(rootEntries, CONFIG_DIR, where, commit);
  if (!dirEntry.ok) return dirEntry;
  if (dirEntry.value === undefined) return ok(null);
  if (dirEntry.value.type !== "tree" || dirEntry.value.mode !== DIR_MODE)
    return unverified(
      where,
      `${CONFIG_DIR} at commit ${commit} is not a directory`,
    );
  const dir = fieldsOf(repo.dir);
  const dirEntries = dir?.__typename === "Tree" ? entriesOf(dir) : undefined;
  if (dirEntries === undefined)
    return unverified(
      where,
      `${CONFIG_DIR} at commit ${commit} could not be listed`,
    );
  const fileEntry = entryNamed(dirEntries, CONFIG_FILE, where, commit);
  if (!fileEntry.ok) return fileEntry;
  if (fileEntry.value === undefined) return ok(null);
  if (
    fileEntry.value.type !== "blob" ||
    !FILE_MODES.includes(fileEntry.value.mode)
  )
    return unverified(
      where,
      `${OVERLAY_RELPATH} at commit ${commit} is not a regular file`,
    );
  return blobText(repo.file, where, commit);
}

/** Targets named by `text` under one environment layer view. */
function targetsInLayer(
  label: string,
  text: string | null,
  env: Environment,
): Outcome<readonly Remote[]> {
  const config = readConfigurationText(label, text, env);
  return config.ok ? configuredTargets(config.value) : config;
}

/** Checks for a relative `JIG_OVERLAY`, which would point at an arbitrary path inside a PR worktree. */
function overlayProblem(
  where: string,
  env: Environment | undefined,
): Refusal | undefined {
  const overlay = env?.JIG_OVERLAY?.trim();
  return overlay !== undefined && overlay !== "" && !isAbsolute(overlay)
    ? unverified(
        where,
        "JIG_OVERLAY is a relative path, so which configuration file the pull request's worktree reads cannot be proven; use an absolute path or unset it",
      )
    : undefined;
}

/**
 * Reads `.config/jig.yaml` at `commit` of `repository` on GitHub and returns
 * every configured repository target it names (or a refusal when the file
 * cannot be verified or names an unproven tracker or board).
 */
export async function pullHeadConfigTargets(
  repository: Repository,
  commit: string,
  where: string,
  github: GitHub,
  deadlineAt: number,
  env?: Environment,
): Promise<Outcome<readonly Remote[]>> {
  const overlay = overlayProblem(where, env);
  if (overlay !== undefined) return overlay;
  const called = await github.api.graphql({
    query: HEAD_CONFIG,
    variables: {
      owner: repository.owner,
      name: repository.name,
      commit,
      dir: `${commit}:${CONFIG_DIR}`,
      file: `${commit}:${OVERLAY_RELPATH}`,
    },
    signal: new AbortController().signal,
    deadlineAt,
  });
  if (!called.ok)
    return unverified(
      where,
      `the configuration at commit ${commit} could not be read (${called.failure.code}: ${called.failure.reason.replace(/\p{Cc}+/gu, " ")})`,
    );
  const repo = fieldsOf(fieldsOf(called.value)?.repository);
  if (repo === undefined)
    return unverified(
      where,
      `GitHub did not show commit ${commit} of that repository`,
    );
  const headText = extractHeadConfig(repo, repository, commit, where);
  if (!headText.ok) return headText;
  const label = `${where}@${commit}`;
  const found: Remote[] = [];
  if (env !== undefined) {
    // A pull request's worktree drops JIG_CONSUMER_ROOT and JIG_OVERLAY (attach-place.ts).
    const { JIG_CONSUMER_ROOT: _, JIG_OVERLAY: __, ...elsewhere } = env;
    const layered = targetsInLayer(label, headText.value, elsewhere);
    if (!layered.ok) return layered;
    found.push(...layered.value);
  }
  if (headText.value !== null) {
    // Also read the head file alone so an environment override cannot mask a managed target it names.
    const own = targetsInLayer(label, headText.value, ONLY_REPOSITORY_LAYER);
    if (!own.ok) return own;
    found.push(...own.value);
  }
  return ok(distinct(found));
}
