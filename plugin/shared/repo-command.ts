/**
 * A command a repository supplies, run under the rules every such command
 * shares (design/tracker-facets.md § Later: the command store):
 *
 * - **Only the repository sets it, from the branch the work merges into.**
 *   The setting is read from `.config/jig.yaml` as that base branch holds
 *   it on the remote (`policySnapshot`; the default branch when no base is
 *   known), never from the user layer, an overlay file or a working tree
 *   under review. Its field is listed in `REPOSITORY_ONLY_FIELDS` as well.
 * - **Its environment is scrubbed** of the tracker and forge tokens the
 *   adapters read (`SCRUBBED_ENV`), so they stay out of its environment and
 *   its logs. That is not containment: it runs as the same user, so what
 *   bounds it is the review of the base branch that names it.
 * - **It is bounded**: a deadline, and at most `MAX_OUTPUT_BYTES` of
 *   standard output.
 * - **Its failures are redacted** to one bounded line (`oneLine`).
 * - **A caller that runs a program from the repository opts in** to the
 *   base branch's files (`withPolicyTree`), so the setting and the
 *   files it runs come from the same commit. `runRepoCommand` itself runs in
 *   the `cwd` it is given; the CI-log read opts in, the preflight does not.
 *
 * The caller reads the exit code and the output; what they mean is the
 * caller's contract (a preflight's exit 3, a facet store's JSON).
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { registerCleanup } from "./cleanup.ts";
import { OVERLAY_RELPATH, isMapping, jigHome } from "./config-layers.ts";
import { remoteName } from "./consumer.ts";
import { attempt, failed, ok, type Outcome } from "./outcome.ts";
import { git, gitIdentityEnv, run } from "./proc.ts";
import { REPO_COMMAND_MAX_OUTPUT_BYTES } from "./repo-commands.ts";
import {
  chooseBase,
  isBranchName,
  parseBaseRules,
} from "./drive/pr-conventions.ts";
import { load } from "./yaml.ts";

/** The tokens a repository's command never sees. */
export const SCRUBBED_ENV: readonly string[] = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "JIRA_EMAIL",
  "JIRA_API_TOKEN",
  "JIRA_BEARER_TOKEN",
  "JIRA_TOKEN_COMMAND",
  "LINEAR_API_KEY",
  "LINEAR_API_TOKEN",
];

/** The most standard output a command may write; more fails the run. */
const MAX_OUTPUT_BYTES = REPO_COMMAND_MAX_OUTPUT_BYTES;
/** How long a branch's fetch may take before its last-fetched copy is read. */
const FETCH_TIMEOUT_SEC = 30;
/** How long copying the base branch's files may take. */
const EXPORT_TIMEOUT_SEC = 120;
/**
 * The git flags of every read of the repository here: no replacement objects
 * (they would show a commit other than the one asked for), and no
 * working-tree hook or file-system monitor, which a pull request could set.
 */
const GIT_READ_FLAGS = [
  "--no-optional-locks",
  "--no-replace-objects",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
] as const;

/** The options of a git call that reads this repository, scrubbed of inherited repository variables. */
function readOptions(
  env: Record<string, string | undefined> = {},
  timeoutSec = FETCH_TIMEOUT_SEC,
) {
  return {
    env: { ...gitIdentityEnv(), ...env },
    stderr: "pipe" as const,
    timeoutSec,
  };
}

/** A full commit id: the only form `withPolicyTree` takes. */
const COMMIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** How many characters of a reason or a failure's output a line keeps. */
const LINE_CHARS = 300;

/** One line of at most `chars`, with control characters made spaces. */
export function oneLine(text: string, chars = LINE_CHARS): string {
  const line = text.replace(/\p{Cc}+/gu, " ").trim();
  return line.length > chars ? `${line.slice(0, chars)}…` : line;
}

export type RepoCommandResult =
  | { kind: "exited"; code: number; stdout: string; stderrTail: string }
  /** It did not answer: still running at the deadline, could not start, or wrote too much. */
  | { kind: "failed"; reason: string };

export interface RepoCommand {
  /** The command line, as the repository wrote it; it runs through the platform shell. */
  command: string;
  /** Where it runs: the repository root. */
  cwd: string;
  /** Text on its standard input. */
  stdin?: string;
  timeoutSec: number;
  /** How a reason names it, such as `do_item.preflight_command`. */
  name: string;
  /**
   * `cwd` is a `withPolicyTree` copy of the base branch's files, which the
   * repository already trusts: the command trusts the copy's mise
   * configuration on its behalf, as the repository's own checkout does.
   */
  policyTree?: boolean;
}

/** The environment a repository's command runs in. */
export function scrubbedEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  // Windows reads environment names case-insensitively, so match likewise.
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!SCRUBBED_ENV.includes(key.toUpperCase())) out[key] = value;
  }
  return out;
}

/** The mise setting naming the directories whose configuration is trusted. */
const MISE_TRUSTED = "MISE_TRUSTED_CONFIG_PATHS";
/** How long asking mise which directories it trusts may take. */
const MISE_ASK_TIMEOUT_SEC = 10;

/**
 * The directories mise trusts for a command run with `env`, as mise itself
 * reports them from `cwd`: its global and system `trusted_config_paths`,
 * or `MISE_TRUSTED` when `env` sets it, since that replaces them rather
 * than adding to them. `env`'s own list when mise is not installed (no
 * configuration of its then applies); `null` when mise ran and could not
 * say.
 */
async function miseTrusted(
  env: Record<string, string | undefined>,
  cwd: string,
  timeoutSec: number,
): Promise<string[] | null> {
  const result = await run(["mise", "settings", "get", MISE_TRUSTED_SETTING], {
    cwd,
    env,
    timeoutSec: Math.min(MISE_ASK_TIMEOUT_SEC, timeoutSec),
    maxBufferBytes: MAX_OUTPUT_BYTES,
  });
  if (result.spawnFailed)
    return (env[MISE_TRUSTED] ?? "").split(delimiter).filter((p) => p !== "");
  if (result.code !== 0 || result.timedOut) return null;
  return parseMiseList(result.stdout);
}

/** The setting `MISE_TRUSTED` sets, as `mise settings get` names it. */
const MISE_TRUSTED_SETTING = "trusted_config_paths";

/** A list `mise settings get` printed (a TOML array; empty when unset); `null` when it is not one. */
export function parseMiseList(text: string): string[] | null {
  const value = text.trim();
  if (value === "") return [];
  const parsed = attempt("unreadable", "mise's answer", () =>
    Bun.TOML.parse(`list = ${value}`),
  );
  if (!parsed.ok) return null;
  const list = (parsed.value as { list?: unknown }).list;
  return Array.isArray(list) && list.every((p) => typeof p === "string")
    ? list.filter((p) => p !== "")
    : null;
}

/**
 * The `MISE_TRUSTED` value that trusts `tree` beside `trusted`, the
 * directories mise already trusts; `null` when the list cannot hold them,
 * since mise reads a path holding the list's separator as several paths and
 * would trust each, not the directory named.
 */
export function miseTrustedWith(
  trusted: readonly string[],
  tree: string,
): string | null {
  const paths = [...trusted, tree];
  return paths.some((path) => path.includes(delimiter))
    ? null
    : paths.join(delimiter);
}

/**
 * The environment `spec` runs in: `scrubbedEnv`, and for a command in a
 * policy tree the tree added to `MISE_TRUSTED` beside every directory mise
 * already trusts, so setting it takes no trust away. mise compares a
 * configuration file's resolved path, so the tree is named resolved too.
 * Where that list cannot be read or written, the environment is left as
 * it is and the copy is not trusted.
 */
async function commandEnv(
  spec: RepoCommand,
): Promise<Record<string, string | undefined>> {
  const env = scrubbedEnv();
  if (spec.policyTree !== true) return env;
  const real = attempt("unreadable", "the copy's directory", () =>
    realpathSync(spec.cwd),
  );
  const tree = real.ok ? real.value : resolve(spec.cwd);
  // Asked from beside the copy: the same parents' configuration applies,
  // and the copy's own, not yet trusted, does not.
  const trusted = await miseTrusted(env, dirname(tree), spec.timeoutSec);
  const value = trusted === null ? null : miseTrustedWith(trusted, tree);
  return value === null ? env : { ...env, [MISE_TRUSTED]: value };
}

/** Run a repository's command and read how it ended. */
export async function runRepoCommand(
  spec: RepoCommand,
): Promise<RepoCommandResult> {
  const started = performance.now();
  const env = await commandEnv(spec);
  const timeoutSec =
    spec.policyTree === true
      ? spec.timeoutSec - (performance.now() - started) / 1_000
      : spec.timeoutSec;
  const argv =
    process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", spec.command]
      : ["sh", "-c", spec.command];
  const result =
    timeoutSec <= 0
      ? null
      : await run(argv, {
          cwd: spec.cwd,
          env,
          timeoutSec,
          maxBufferBytes: MAX_OUTPUT_BYTES,
          ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
        });
  if (result === null || result.timedOut)
    return {
      kind: "failed",
      reason: `${spec.name} was still running after ${spec.timeoutSec}s and was stopped`,
    };
  if (result.spawnFailed)
    return {
      kind: "failed",
      reason: `${spec.name} could not start: ${oneLine(result.stderr)}`,
    };
  if (
    result.bufferExceeded ||
    Buffer.byteLength(result.stdout) > MAX_OUTPUT_BYTES
  )
    return {
      kind: "failed",
      reason: `${spec.name} wrote more than ${MAX_OUTPUT_BYTES / 1024} KiB of output`,
    };
  return {
    kind: "exited",
    code: result.code,
    stdout: result.stdout,
    stderrTail: oneLine(result.stderrTail),
  };
}

/** The default branch, as `<remote>/HEAD` names it in this clone; `null` when it names none. */
async function defaultBranchRef(
  root: string,
  remote: string,
): Promise<string | null> {
  const head = await git(
    [
      "-C",
      root,
      ...GIT_READ_FLAGS,
      "symbolic-ref",
      "--quiet",
      // Not `--short`: a tag named like the branch makes it print an
      // unambiguous name that no longer starts with the remote's.
      `refs/remotes/${remote}/HEAD`,
    ],
    readOptions(),
  );
  const full = head.stdout.trim();
  const name = full.startsWith("refs/remotes/")
    ? full.slice("refs/remotes/".length)
    : "";
  return head.code === 0 && name.startsWith(`${remote}/`) ? name : null;
}

/** The remote this clone fetches from, or why it cannot be named. */
function remoteOf(
  root: string,
  trustedRemote?: string,
): Outcome<string, "unreadable"> {
  if (trustedRemote !== undefined) return ok(trustedRemote);
  try {
    return ok(remoteName(root));
  } catch (error) {
    return failed(
      "unreadable",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** One branch's `.config/jig.yaml` as read: the ref, its commit and the parsed file (`null` when it has none). */
export interface BranchConfig {
  ref: string;
  commit: string;
  config: unknown;
  /** The fetch failed, so this is the copy the clone last fetched. */
  stale: boolean;
}

/**
 * `.config/jig.yaml` as the default branch holds it, parsed; `null` when
 * that branch has no such file. The branch is fetched first, within a
 * deadline. Writes that require a successful refresh opt in with `fresh`;
 * the default is to read this clone's last fetched copy when offline.
 * A caller may supply a remote it resolved independently of the overlay.
 */
export async function defaultBranchConfig(
  root: string,
  {
    fresh = false,
    remote: trustedRemote,
  }: { fresh?: boolean; remote?: MergeTarget["remote"] } = {},
): Promise<Outcome<BranchConfig, "unreadable">> {
  const remote = remoteOf(root, trustedRemote?.name);
  if (!remote.ok) return remote;
  const ref = await defaultBranchRef(root, remote.value);
  if (ref === null) return noDefaultBranch(remote.value);
  return branchConfig(
    root,
    remote.value,
    ref,
    fresh,
    trustedRemote?.cachedOnly,
  );
}

function noDefaultBranch(remote: string): Outcome<never, "unreadable"> {
  return failed(
    "unreadable",
    `this clone names no default branch (${remote}/HEAD is unset; git remote set-head ${remote} --auto sets it)`,
  );
}

/**
 * What a policy read knows of the branch the work merges into. Policy comes
 * from that branch, never from the head under review; the default branch
 * answers only when no base is known.
 */
export interface MergeTarget {
  /** A policy remote the caller resolved independently of the checkout's overlay. */
  remote?: { name: string; cachedOnly?: boolean };
  /** The branch the work merges into (a pull request's base), without the remote's prefix. */
  base?: string;
  /**
   * The labels of the item the work is for, asked only when `routing`, the
   * default branch, routes items by label (`pull_requests.base_rules`).
   */
  itemLabels?: (
    routing: BranchConfig,
  ) => Promise<Outcome<readonly string[], PolicyFailure>>;
  /**
   * Whether the forge requires a pull request for changes into `branch`,
   * asked of every base other than the default branch: only such a base's
   * policy was reviewed. Without it, such a base is not read.
   */
  reviewed?: (branch: string) => Promise<Outcome<boolean, "unreadable">>;
}

/**
 * Why a policy read failed: `unreadable` when the default branch could not
 * be read (callers keep their behaviour for a clone with no readable
 * default branch); `base-unreadable` when a base was known, or the routing
 * to it, and could not be read or checked, which always refuses.
 */
export type PolicyFailure = "unreadable" | "base-unreadable";

/**
 * One decision's policy: the file one commit of one branch holds, and
 * whether the work's base was known. A decision reads it once and takes
 * every setting from it (`policyFields`), so two of its settings never come
 * from two commits or two bases.
 */
export type PolicySnapshot = BranchConfig & { fromBase: boolean };

/** The variable a launcher names the work's base branch in. */
const BASE_VARIABLE = "DRIVE_PR_BASE_BRANCH";

/** `read`, its failure counted as a known base's. */
function ofBase<T>(
  read: Outcome<T, PolicyFailure>,
): Outcome<T, "base-unreadable"> {
  return read.ok
    ? read
    : failed("base-unreadable", read.failure.reason, read.failure.cause);
}

/**
 * `.config/jig.yaml` as the branch the work merges into holds it: `base`
 * when the caller knows it, else the base `DRIVE_PR_BASE_BRANCH` names,
 * else the base the default branch chooses (`pull_requests.base_rules` for
 * the item's labels, then `repository.base_branch`), else the default
 * branch itself. The routing is read from the default branch, since the
 * base is not known before it. A base other than the default branch is read
 * only where `reviewed` says the forge requires a pull request for changes
 * into it; one open to direct pushes gives way to the default
 * branch's policy.
 *
 * A known base needs a fresh read: a branch that cannot be fetched, does
 * not exist or cannot be checked fails it, and neither the clone's last
 * copy nor the default branch stands in. Only with no base known is the
 * default branch's last fetched copy read when the fetch fails.
 */
export async function policySnapshot(
  root: string,
  { base, itemLabels, reviewed, remote: trustedRemote }: MergeTarget = {},
): Promise<Outcome<PolicySnapshot, PolicyFailure>> {
  const named = base ?? nonEmpty(process.env[BASE_VARIABLE]);
  if (named !== undefined && !isBranchName(named))
    return failed(
      "base-unreadable",
      `the base branch ${oneLine(JSON.stringify(named), 80)} is not a branch name`,
    );
  // With a base named, nothing that keeps it from being read counts as a
  // clone with no default branch.
  const known = (
    failure: Outcome<never, "unreadable">,
  ): Outcome<never, PolicyFailure> =>
    named === undefined ? failure : ofBase(failure);
  const remote = remoteOf(root, trustedRemote?.name);
  if (!remote.ok) return known(remote);
  const ref = await defaultBranchRef(root, remote.value);
  if (ref === null) return known(noDefaultBranch(remote.value));
  const readBranch = (branch: string, fresh: boolean) =>
    branchConfig(root, remote.value, branch, fresh, trustedRemote?.cachedOnly);
  // A base's own policy where the forge reviews the base; else, and for the
  // default branch itself, the default branch's.
  const atBase = async (
    branch: string,
    atDefault: () => Promise<Outcome<BranchConfig, "unreadable">>,
  ): Promise<Outcome<PolicySnapshot, PolicyFailure>> => {
    const own = `${remote.value}/${branch}`;
    const trusted =
      own === ref ? ok(false) : await baseReviewed(branch, reviewed);
    if (!trusted.ok) return trusted;
    const read = ofBase(
      trusted.value ? await readBranch(own, true) : await atDefault(),
    );
    return read.ok ? ok({ ...read.value, fromBase: true }) : read;
  };
  if (named !== undefined) return atBase(named, () => readBranch(ref, true));
  const read = await readBranch(ref, false);
  if (!read.ok) return read;
  const chosen = ofBase(await routedBase(read.value, itemLabels));
  if (!chosen.ok) return chosen;
  if (chosen.value === null) return ok({ ...read.value, fromBase: false });
  return read.value.stale
    ? failed(
        "base-unreadable",
        `${ref}, which names the base ${chosen.value}, could not be fetched`,
      )
    : atBase(chosen.value, async () => read);
}

/** Whether `branch`'s policy may be read, as `reviewed` says; a failure when it cannot say. */
async function baseReviewed(
  branch: string,
  reviewed: MergeTarget["reviewed"],
): Promise<Outcome<boolean, "base-unreadable">> {
  if (reviewed === undefined)
    return failed(
      "base-unreadable",
      `nothing can tell whether the forge requires a pull request for changes into the base ${branch}, so its policy is not read`,
    );
  return ofBase(await reviewed(branch));
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/**
 * The base the default branch's configuration chooses for the work, `null`
 * for the default branch: the base of the first `pull_requests.base_rules`
 * entry the item's labels match, else `repository.base_branch`.
 */
async function routedBase(
  routing: BranchConfig,
  itemLabels: MergeTarget["itemLabels"],
): Promise<Outcome<string | null, PolicyFailure>> {
  const { ref, config } = routing;
  if (!isMapping(config)) return ok(null);
  const repository = config.repository;
  const declared = isMapping(repository) ? repository.base_branch : undefined;
  if (
    declared !== undefined &&
    declared !== null &&
    (typeof declared !== "string" || !isBranchName(declared))
  )
    return failed(
      "unreadable",
      `repository.base_branch in ${OVERLAY_RELPATH} on ${ref} is not a branch name`,
    );
  const fallback = typeof declared === "string" ? declared : null;
  const pulls = config.pull_requests;
  const raw = isMapping(pulls) ? pulls.base_rules : undefined;
  const rules = attempt(
    "unreadable",
    `pull_requests.base_rules in ${OVERLAY_RELPATH} on ${ref}`,
    () => parseBaseRules(raw),
  );
  if (!rules.ok) return rules;
  if (rules.value.length === 0 || itemLabels === undefined) return ok(fallback);
  const labels = await itemLabels(routing);
  if (!labels.ok) return labels;
  const chosen = chooseBase(rules.value, labels.value, fallback ?? "");
  return ok(chosen.base === "" ? null : chosen.base);
}

async function refreshBranch(
  root: string,
  remote: string,
  ref: string,
  cachedOnly: boolean,
): Promise<string | null> {
  if (cachedOnly) return "the clone has no configured policy remote";
  const fetched = await git(
    [
      "-C",
      root,
      ...GIT_READ_FLAGS,
      "fetch",
      "--quiet",
      remote,
      // A clone's fetch refspec may track only other branches.
      `+refs/heads/${ref.slice(remote.length + 1)}:refs/remotes/${ref}`,
    ],
    readOptions(),
  );
  return fetched.code === 0
    ? null
    : oneLine(fetched.stderrTail || fetched.stderr);
}

/**
 * `.config/jig.yaml` at the remote-tracking ref. A failed refresh leaves
 * the clone's last copy marked `stale`, and refuses when `fresh` is set.
 */
async function branchConfig(
  root: string,
  remote: string,
  ref: string,
  fresh: boolean,
  cachedOnly = false,
): Promise<Outcome<BranchConfig, "unreadable">> {
  const fetchFailure = await refreshBranch(root, remote, ref, cachedOnly);
  const stale = fetchFailure !== null;
  if (fresh && stale)
    return failed("unreadable", `${ref} could not be fetched: ${fetchFailure}`);
  const resolved = await git(
    [
      "-C",
      root,
      ...GIT_READ_FLAGS,
      "rev-parse",
      "--verify",
      "--quiet",
      // The full name: a tag named like the short one would win otherwise.
      `refs/remotes/${ref}^{commit}`,
    ],
    readOptions(),
  );
  const commit = resolved.stdout.trim();
  if (resolved.code !== 0 || commit === "")
    return failed("unreadable", `${ref} names no commit in this clone`);
  const show = await git(
    ["-C", root, ...GIT_READ_FLAGS, "show", `${commit}:${OVERLAY_RELPATH}`],
    readOptions(),
  );
  // A branch with no configuration file sets nothing.
  if (
    show.code !== 0 &&
    /does not exist|exists on disk, but not in/.test(show.stderr)
  )
    return ok({ ref, commit, config: null, stale });
  if (show.code !== 0)
    return failed(
      "unreadable",
      `${OVERLAY_RELPATH} on ${ref} could not be read: ${oneLine(show.stderrTail || show.stderr)}`,
    );
  try {
    return ok({ ref, commit, config: load(show.stdout), stale });
  } catch (error) {
    return failed(
      "unreadable",
      `${OVERLAY_RELPATH} on ${ref} does not parse: ${oneLine(error instanceof Error ? error.message : String(error))}`,
    );
  }
}

/**
 * The repository file `path` as `commit` holds it in the clone at `root`,
 * `null` when the commit has no such file; a failure when the commit or the
 * file cannot be read. The read refuses replacement refs, hooks and
 * file-system monitors, as every read of the clone here does.
 */
export async function readFileAtCommit(
  root: string,
  commit: string,
  path: string,
): Promise<Outcome<string | null, "unreadable">> {
  if (!COMMIT_ID.test(commit))
    return failed(
      "unreadable",
      `${oneLine(commit, 80)} is not a full commit id`,
    );
  const listed = await git(
    [
      "-C",
      root,
      ...GIT_READ_FLAGS,
      "ls-tree",
      "--full-tree",
      "--name-only",
      commit,
      "--",
      path,
    ],
    readOptions(),
  );
  if (listed.code !== 0)
    return failed(
      "unreadable",
      `${path} at ${commit.slice(0, 12)} could not be listed: ${oneLine(listed.stderrTail || listed.stderr)}`,
    );
  if (listed.stdout.trim() === "") return ok(null);
  const read = await git(
    ["-C", root, ...GIT_READ_FLAGS, "cat-file", "blob", `${commit}:${path}`],
    readOptions(),
  );
  if (read.code !== 0)
    return failed(
      "unreadable",
      `${path} at ${commit.slice(0, 12)} could not be read: ${oneLine(read.stderrTail || read.stderr)}`,
    );
  return ok(read.stdout);
}

/**
 * Fields of a snapshot's `.config/jig.yaml` (`section.field`), each `null`
 * when it does not set it, with the ref and the commit it holds them at. A
 * snapshot that was not read, or whose file or
 * section is no mapping, is a failure: the caller decides whether that
 * refuses.
 */
export function policyFields(
  read: Outcome<PolicySnapshot, PolicyFailure>,
  section: string,
  fields: readonly string[],
): Outcome<
  { values: Record<string, unknown>; ref: string; commit: string },
  PolicyFailure
> {
  if (!read.ok) return read;
  const { ref, commit, config, fromBase } = read.value;
  const malformed = (what: string) =>
    failed(
      fromBase ? "base-unreadable" : "unreadable",
      `${what} is not a mapping`,
    );
  if (config !== null && config !== undefined && !isMapping(config))
    return malformed(`${OVERLAY_RELPATH} on ${ref}`);
  const part = config?.[section] ?? {};
  if (!isMapping(part))
    return malformed(`${section} in ${OVERLAY_RELPATH} on ${ref}`);
  const values = Object.fromEntries(
    fields.map((field) => [field, part[field] ?? null]),
  );
  return ok({ values, ref, commit });
}

/**
 * Run `use` in a directory holding the files of `commit` (a commit of the
 * base branch, as `policySnapshot` names it), and remove the
 * directory afterwards, however `use` ends, a termination signal included.
 * The copy is made in a scratch repository of its own that reads the
 * clone's objects: the clone's index, working tree, branches, configuration
 * (so no smudge or process filter it names) and hooks are never consulted,
 * and nothing of the working tree reaches the copy: a command run there
 * executes the reviewed program, never a pull request's edit of it. The git
 * calls run without the tracker and forge tokens. It holds tracked files
 * only: nothing installed or generated beside them (`node_modules`, build
 * output) is in it, and it is not a git checkout. `commit` is a full commit
 * id.
 */
export async function withPolicyTree<T>(
  root: string,
  commit: string,
  use: (dir: string) => Promise<T>,
): Promise<Outcome<T, "unreadable">> {
  if (!COMMIT_ID.test(commit))
    return failed(
      "unreadable",
      `the base branch's files could not be copied: ${oneLine(commit, 80)} is not a full commit id`,
    );
  let scratch: string;
  try {
    // Under the Jig home, not the system's temporary directory: a program
    // that loads a module looks in every parent's `node_modules`, and on a
    // shared host anyone can create one beside the system's directory.
    const parent = join(jigHome(), "tmp");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    scratch = mkdtempSync(join(parent, "default-branch-"));
  } catch (error) {
    return failed(
      "unreadable",
      `a copy of the base branch's files could not be started: ${oneLine(error instanceof Error ? error.message : String(error))}`,
    );
  }
  const remove = () => {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // A leftover temporary directory is not the command's failure.
    }
  };
  // A termination signal ends the process without running a `finally`.
  const cleanup = registerCleanup(remove);
  try {
    const tree = join(scratch, "tree");
    const gitDir = join(scratch, "git");
    const made = attempt("unreadable", "the copy's directory", () =>
      mkdirSync(tree),
    );
    if (!made.ok) return made;
    const source = await readCloneObjects(root, commit);
    if (!source.ok) return source;
    const copied = await copyCommit(source.value, commit, gitDir, tree);
    if (!copied.ok) return copied;
    return ok(await use(tree));
  } finally {
    cleanup[Symbol.dispose]();
    remove();
  }
}

/** The standard output of one read of the clone, or why it failed. */
async function readClone(
  root: string,
  what: string,
  args: string[],
  stdin?: string,
  env: Record<string, string | undefined> = {},
): Promise<Outcome<string, "unreadable">> {
  const result = await git(["-C", root, ...GIT_READ_FLAGS, ...args], {
    ...readOptions(env, EXPORT_TIMEOUT_SEC),
    ...(stdin === undefined ? {} : { stdin }),
  });
  return result.code === 0
    ? ok(result.stdout)
    : failed(
        "unreadable",
        `${what}: ${oneLine(result.stderrTail || result.stderr)}`,
      );
}

/**
 * What the scratch copy needs of the clone: where its objects are and their
 * hash format, after every file of `commit` is present in them (a partial
 * clone fetches the missing ones here, through its own configuration, since
 * the scratch repository has no remote of its own).
 */
async function readCloneObjects(
  root: string,
  commit: string,
): Promise<
  Outcome<{ objectsPath: string; objectFormat: string }, "unreadable">
> {
  const objects = await readClone(
    root,
    "the clone's objects could not be found",
    ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
  );
  if (!objects.ok) return objects;
  const format = await readClone(
    root,
    "the clone's object format could not be read",
    ["rev-parse", "--show-object-format"],
  );
  if (!format.ok) return format;
  const short = commit.slice(0, 12);
  // `--missing=print` lists what is absent without fetching it one object at
  // a time, on every git a partial clone can run on; a submodule's commit is
  // not walked, since it lives in its own object store.
  const absentFrom = async (): Promise<Outcome<string[], "unreadable">> => {
    const listed = await readClone(
      root,
      `the base branch's files at ${short} could not be read`,
      ["rev-list", "--objects", "--no-walk", "--missing=print", commit],
    );
    if (!listed.ok) return listed;
    return ok(
      listed.value
        .split("\n")
        .map((line) => /^\?([0-9a-f]+)$/.exec(line)?.[1])
        .filter((id): id is string => id !== undefined),
    );
  };
  let absent = await absentFrom();
  if (!absent.ok) return absent;
  if (absent.value.length > 0) {
    const fetched = await hydrate(root, absent.value, async () => {
      const left = await absentFrom();
      return left.ok ? left.value : null;
    });
    if (!fetched.ok) return fetched;
    absent = await absentFrom();
    if (!absent.ok) return absent;
    if (absent.value.length > 0)
      return failed(
        "unreadable",
        `the base branch's files at ${short} are not all in the clone`,
      );
  }
  return ok({
    objectsPath: objects.value.trim(),
    objectFormat: format.value.trim(),
  });
}

/** Whether a `remote.<name>.promisor` value is true, as git reads a boolean. */
function promisorEnabled(value: string): boolean {
  return value === "" || /^(true|yes|on|1)$/i.test(value);
}

/**
 * The clone's promisor remotes, in the order git tries them: those named by
 * `remote.<name>.promisor` (when true) or `remote.<name>.partialCloneFilter`,
 * in configuration order, then the one `extensions.partialClone` names, which
 * git always moves to the end.
 */
export async function promisorRemotes(root: string): Promise<string[]> {
  const listed = await readClone(root, "the clone's promisor remotes", [
    "config",
    "--null",
    "--get-regexp",
    "^(remote\\..+\\.(promisor|partialclonefilter)|extensions\\.partialclone)$",
  ]);
  if (!listed.ok) return [];
  const names: string[] = [];
  let designated: string | undefined;
  for (const entry of listed.value.split("\0")) {
    const split = entry.indexOf("\n");
    const key = split < 0 ? entry : entry.slice(0, split);
    const value = split < 0 ? "" : entry.slice(split + 1);
    if (key === "extensions.partialclone") designated = value || designated;
    else {
      const name = promisorName(key, value);
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return designated
    ? [...names.filter((n) => n !== designated), designated]
    : names;
}

/** The remote a `remote.<name>.promisor` or `.partialclonefilter` entry enables. */
function promisorName(key: string, value: string): string | undefined {
  const remote = /^remote\.(.+)\.(promisor|partialclonefilter)$/.exec(key);
  if (!remote) return undefined;
  return remote[2] === "partialclonefilter" || promisorEnabled(value)
    ? remote[1]
    : undefined;
}

const UNFETCHED = failed(
  "unreadable",
  "the base branch's missing files are not all on the clone's promisor remotes",
);

/** Fetch `ids` from one remote of the clone, in one request. */
function fetchFrom(root: string, name: string, ids: string[]) {
  return readClone(
    root,
    "the base branch's missing files could not be fetched",
    ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", name, "--stdin"],
    `${ids.join("\n")}\n`,
  );
}

/**
 * Fetch `ids` in one request from each promisor remote in turn until none
 * of them is still missing, as git does; `stillAbsent` rereads what is left
 * after every attempt, a failed one included, since a fetch that fails can
 * still have installed objects. What a fetch newly exposes (the contents of
 * a tree a tree filter left out) is fetched in a further pass for as long as
 * a pass makes progress, that is, for as long as it installs something it was
 * asked for: the repository's finite object count ends the loop, so no depth
 * or pass ceiling applies.
 */
async function hydrate(
  root: string,
  ids: string[],
  stillAbsent: () => Promise<string[] | null>,
): Promise<Outcome<null, "unreadable">> {
  const remotes = await promisorRemotes(root);
  if (remotes.length === 0)
    return failed(
      "unreadable",
      "some of the base branch's files could not be fetched: the clone has no remote to fetch them from",
    );
  let wanted = ids;
  let last: Outcome<null, "unreadable"> = UNFETCHED;
  for (let progressed = true; progressed; ) {
    progressed = false;
    for (const name of remotes) {
      const fetched = await fetchFrom(root, name, wanted);
      last = fetched.ok ? UNFETCHED : fetched;
      const left = await stillAbsent();
      if (left === null || left.length === 0) return ok(null);
      const absentNow = new Set(left);
      if (wanted.some((id) => !absentNow.has(id))) progressed = true;
      wanted = left;
    }
  }
  return last;
}

/**
 * Copy the files of `commit` into `tree` through a scratch repository at
 * `gitDir` whose objects are the clone's, with no token, no user or system
 * configuration and no inherited repository.
 */
async function copyCommit(
  source: { objectsPath: string; objectFormat: string },
  commit: string,
  gitDir: string,
  tree: string,
): Promise<Outcome<null, "unreadable">> {
  const env = {
    ...scrubbedEnv(gitIdentityEnv()),
    GIT_CONFIG_GLOBAL: devNull(),
    GIT_CONFIG_SYSTEM: devNull(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_DIR: gitDir,
    GIT_WORK_TREE: tree,
    // The attributes of the commit, not of any working tree. Git before
    // 2.41 ignores this and reads the scratch tree's own, which holds the
    // commit's files and no filter that anything configures.
    GIT_ATTR_SOURCE: commit,
  };
  const run = async (args: string[], inRepository: boolean) => {
    const result = await git([...GIT_READ_FLAGS, ...args], {
      env: inRepository
        ? env
        : { ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined },
      stderr: "pipe" as const,
      timeoutSec: EXPORT_TIMEOUT_SEC,
    });
    return result.code === 0
      ? ok(null)
      : failed(
          "unreadable",
          `the base branch's files at ${commit.slice(0, 12)} could not be copied: ${oneLine(result.stderrTail || result.stderr)}`,
        );
  };
  const initialised = await run(
    [
      "init",
      "--quiet",
      "--bare",
      `--object-format=${source.objectFormat}`,
      gitDir,
    ],
    false,
  );
  if (!initialised.ok) return initialised;
  // A file, not the environment's list: its entries are paths, and a path
  // may hold the list's separator. Quoted when it holds anything the file's
  // format reads specially.
  const alternate = attempt("unreadable", "the copy's object source", () =>
    writeFileSync(
      join(gitDir, "objects", "info", "alternates"),
      `${alternateEntry(source.objectsPath)}\n`,
    ),
  );
  if (!alternate.ok) return alternate;
  const read = await run(["read-tree", commit], true);
  return read.ok ? run(["checkout-index", "--all", "--force"], true) : read;
}

/** One line of an alternates file: the path, C-quoted when it needs it. */
function alternateEntry(path: string): string {
  if (!/["\\\n#]|^\s|\s$/.test(path)) return path;
  return `"${path.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n")}"`;
}

function devNull(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}
