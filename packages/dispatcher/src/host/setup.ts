// Scope: what a repository's owner says about preparing an agent's workspace.
// It is read from the base commit that the order names, never from the files of
// the worktree: in a repair round those are the pull request's own, and an
// agent wrote them.
import {
  DEFAULT_HOLD_LABELS,
  parseHoldLabels,
} from "@jig/protocol/hold-labels";
import {
  MISE_FILES,
  readPinnedToolsWith,
  type PinnedTool,
} from "@jig/protocol/pinned-tools";
import {
  type ReviewSizeBounds,
  reviewSizeBounds,
} from "../../../../plugin/shared/pickup/review-size.ts";
import { load } from "../../../../plugin/shared/yaml.ts";
import { ProgramFailed } from "./process.ts";

const CONFIG = ".config/jig.yaml";
export const DEFAULT_MINUTES = 5;
export const MOST_MINUTES = 60;
const KEYS = ["setup", "setup_timeout_minutes"];
/** The commit before every first one: git knows its tree without storing it. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const NPM = "registry.npmjs.org:443";
const PYPI = ["pypi.org:443", "files.pythonhosted.org:443"];
/** The public registries of the package manager that writes a lockfile. */
const PUBLIC_REGISTRIES: Readonly<Record<string, readonly string[]>> = {
  "bun.lock": [NPM],
  "bun.lockb": [NPM],
  "package-lock.json": [NPM],
  "npm-shrinkwrap.json": [NPM],
  "pnpm-lock.yaml": [NPM],
  "yarn.lock": [NPM, "registry.yarnpkg.com:443"],
  "Cargo.lock": ["index.crates.io:443", "static.crates.io:443"],
  "go.sum": ["proxy.golang.org:443", "sum.golang.org:443"],
  "poetry.lock": PYPI,
  "uv.lock": PYPI,
};

export interface Setup {
  /** Shell commands, in order. Without them the install is derived. */
  readonly commands?: readonly string[];
  /** How long all of it may take. */
  readonly minutes: number;
  /** The paths of the lockfiles that the base commit holds. */
  readonly lockfiles: readonly string[];
  /** The tools that the base commit's mise configuration pins. */
  readonly tools?: readonly PinnedTool[];
}

/** The public registries that lockfiles ask for, as `host:port`. */
export const registriesOf = (lockfiles: readonly string[]): string[] => [
  ...new Set(
    lockfiles.flatMap(
      (path) => PUBLIC_REGISTRIES[path.split("/").at(-1) ?? ""] ?? [],
    ),
  ),
];

type Git = (args: readonly string[], signal: AbortSignal) => Promise<string>;

const invalid = (what: string) =>
  new ProgramFailed(`${CONFIG} of the base commit cannot be used: ${what}`);

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCommand = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** The `workspace` section of a configuration file's text. */
export function parseSetup(text: string): Omit<Setup, "lockfiles"> {
  let config: unknown;
  try {
    config = Bun.YAML.parse(text);
  } catch (error) {
    throw invalid(`it is not YAML (${String(error).slice(0, 200)})`);
  }
  if (config === null) return { minutes: DEFAULT_MINUTES };
  if (!isMapping(config)) throw invalid("it is not a mapping");
  const workspace = config.workspace ?? {};
  if (!isMapping(workspace)) throw invalid('"workspace" is not a mapping');
  const unknown = Object.keys(workspace).find((key) => !KEYS.includes(key));
  if (unknown) throw invalid(`"workspace" has an unknown field, ${unknown}`);
  const commands = workspace.setup ?? undefined;
  const minutes = workspace.setup_timeout_minutes ?? DEFAULT_MINUTES;
  if (
    commands !== undefined &&
    !(Array.isArray(commands) && commands.every(isCommand))
  )
    throw invalid('"workspace.setup" is not a list of commands');
  if (
    typeof minutes !== "number" ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > MOST_MINUTES
  )
    throw invalid(
      `"workspace.setup_timeout_minutes" is not a whole number from 1 to ${MOST_MINUTES}`,
    );
  return { ...(commands ? { commands } : {}), minutes };
}

/** What the commit `base` says. `git` runs in the repository's clone. */
export async function readSetup(
  git: Git,
  base: string,
  signal: AbortSignal,
): Promise<Setup> {
  const names = Object.keys(PUBLIC_REGISTRIES);
  const listed = await git(
    [
      ...["diff-tree", "-r", "-z", EMPTY_TREE, base, "--"],
      ...[CONFIG, ...MISE_FILES, ...names.map((name) => `:(glob)**/${name}`)],
    ],
    signal,
  );
  // Each entry is its modes, digests and status, and then its path. A link or
  // another repository's commit by one of the names says nothing.
  const files = [...listed.matchAll(/:\d+ (\d+) [^\0]*\0([^\0]+)\0/g)].flatMap(
    ([, mode, path]) => (mode?.startsWith("100") && path ? [path] : []),
  );
  const said = files.includes(CONFIG)
    ? parseSetup(await git(["cat-file", "blob", `${base}:${CONFIG}`], signal))
    : { minutes: DEFAULT_MINUTES };
  const miseFiles = new Map<string, string>();
  for (const file of MISE_FILES) {
    if (files.includes(file))
      miseFiles.set(
        file,
        await git(["cat-file", "blob", `${base}:${file}`], signal),
      );
  }
  const parsed = readPinnedToolsWith((file) => {
    const text = miseFiles.get(file);
    return text === undefined ? {} : { text };
  });
  if (!parsed.ok)
    throw new ProgramFailed(
      `The base commit's mise configuration cannot be used: ${parsed.reason}`,
    );
  const mise = new Set<string>(MISE_FILES);
  return {
    ...said,
    lockfiles: files.filter((path) => path !== CONFIG && !mise.has(path)),
    ...(parsed.tools.length === 0 ? {} : { tools: parsed.tools }),
  };
}

/** Read the regular configuration file at the base commit, if present. */
async function readBaseConfig(git: Git, base: string, signal: AbortSignal) {
  const entry = await git(["ls-tree", "-z", base, "--", CONFIG], signal);
  if (!entry) return undefined;
  if (!/^100(644|755) blob /.test(entry))
    throw invalid("it is not a regular file");
  return await git(["cat-file", "blob", `${base}:${CONFIG}`], signal);
}

/** Hold labels configured by `.config/jig.yaml` at `base`, or the defaults
 * when the file is absent. Fails closed on a non-regular file or invalid config. */
export async function readHoldLabels(
  git: Git,
  base: string,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const text = await readBaseConfig(git, base, signal);
  if (text === undefined) return DEFAULT_HOLD_LABELS;
  const holds = parseHoldLabels(text);
  if (!holds) throw invalid("hold labels are invalid");
  return holds;
}

export async function readReviewSizeBounds(
  git: Git,
  base: string,
  signal: AbortSignal,
): Promise<ReviewSizeBounds | undefined> {
  const text = await readBaseConfig(git, base, signal);
  if (text === undefined) return undefined;
  let config: unknown;
  try {
    config = load(text);
  } catch {
    throw invalid("it is not YAML");
  }
  if (config === null || config === undefined) return undefined;
  if (!isMapping(config)) throw invalid("it is not a mapping");
  const dispatch = config.dispatch;
  if (dispatch === undefined || dispatch === null) return undefined;
  if (!isMapping(dispatch)) throw invalid('"dispatch" is not a mapping');
  const value = dispatch.review_size;
  if (value === undefined || value === null) return undefined;
  const bounds = reviewSizeBounds(value);
  if (!bounds)
    throw invalid(
      '"dispatch.review_size" must give positive integers for max_lines and max_files',
    );
  return bounds;
}
