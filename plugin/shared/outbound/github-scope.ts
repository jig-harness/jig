/**
 * The repository a run of `gh` addresses, which the client's stored login
 * may pick its account by.
 *
 * A machine that works for several GitHub accounts often lets the client
 * choose the account per repository: a `gh` wrapper that, with no token in
 * the environment, picks one of the stored logins from the repository the
 * command addresses. One stored login then spends a different account's
 * allowance in each repository, so its quota owner (`github-owner.ts`) is
 * asked and kept per repository: the repository a run addresses is the
 * run's scope, `owner/repo` lowercased, read in this order:
 *
 * 1. the `-R`/`--repo` value (`-R x`, `-Rx`, `-R=x`, `--repo x`,
 *    `--repo=x`); a `HOST/OWNER/REPO` or URL value gives its last two path
 *    segments; failing that, a positional `https://HOST/OWNER/REPO` or
 *    `https://HOST/OWNER/REPO/…` argument;
 * 2. for `gh api`, a route that starts `repos/<owner>/<repo>`;
 * 3. `GH_REPO` in the run's environment;
 * 4. the remote `gh repo set-default` chose, else the `origin` remote, of
 *    the run's working directory, read by local `git config` runs (no
 *    network, a 2-second deadline each) and kept for 30 seconds. A remote in https, `ssh://` or `user@host:owner/repo`
 *    form gives its last two path segments, whatever its host, since an SSH
 *    host alias is a common way to pick an account; a local path gives none.
 *
 * A run that addresses no repository has no scope, and neither has a run
 * with a token in the environment: a token names its own user whatever the
 * repository.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { credentialKey } from "./budget.ts";
import { apiRoute, VALUED } from "./gh-route.ts";
import { githubToken } from "./github-credential.ts";
import { gitConfigEnvOverride, gitIdentityEnv } from "../git-env.ts";
import { swallow } from "../errors.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import { currentMs } from "../time.ts";
import { spawnCommand } from "../windows-command.ts";
import { windowsProcessLifecycle } from "../windows-process.ts";

type Env = Record<string, string | undefined>;

/** How long the local `git config` read of a directory's remote may take. */
const ORIGIN_DEADLINE_MS = 2_000;

/**
 * The `git` executable this run would invoke, resolved before spawning so no
 * spawn depends on a later PATH lookup (Sonar S4036), or `null` when Git is
 * not on the run's `PATH`. Resolved per call because an in-process invocation
 * carries its own environment.
 */
function gitExecutable(env: Env): string | null {
  const path = env.PATH ?? env.Path;
  return path === undefined
    ? Bun.which("git")
    : Bun.which("git", { PATH: path });
}

/**
 * Flags of the common subcommands whose value is free text, never a flag.
 * A short alias that is valued in one subcommand and a switch in another
 * (`-a`, `-m`, `-p`, `-r`) is left out: skipping its next word would hide a
 * `-R` after a switch, while reading it as a switch only misreads a value
 * that is itself a repository flag.
 */
const TEXT_VALUED = new Set([
  "-b",
  "-l",
  "--label",
  "--assignee",
  "-F",
  "--body-file",
  "-t",
  "--template",
  "-M",
  "--milestone",
  "-B",
  "--base",
  "-H",
  "--head",
  "--reviewer",
  "--project",
  "--body",
  "--title",
  "--message",
  "--subject",
  "--search",
  "-S",
]);

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** `owner/repo`, lowercased, from the last two path segments of `path`; `null` when they do not read as one. */
function lastTwo(path: string): string | null {
  const parts = path
    .replace(/[?#].*$/, "")
    .split("/")
    .filter((p) => p !== "");
  const owner = parts.at(-2);
  const repo = parts.at(-1)?.replace(/\.git$/i, "");
  if (owner === undefined || repo === undefined || repo === "") return null;
  return SEGMENT.test(owner) && SEGMENT.test(repo) && !/^\.+$/.test(repo)
    ? `${owner}/${repo}`.toLowerCase()
    : null;
}

/** The repository a `-R` value or `GH_REPO` names: `OWNER/REPO`, `HOST/OWNER/REPO` or a URL. */
export function repoOfName(value: string | undefined): string | null {
  const text = value?.trim() ?? "";
  if (text === "") return null;
  const path = /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
    ? text.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "")
    : text;
  return lastTwo(path);
}

/** The repository a git remote URL names: https, `ssh://` or `user@host:owner/repo` form; `null` for a local path or anything else. */
export function repoOfRemote(url: string): string | null {
  const text = url.trim();
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/[^/]+(\/.*)$/i.exec(text);
  if (scheme !== null)
    return scheme[1]?.toLowerCase() === "file"
      ? null
      : lastTwo(scheme[2] ?? "");
  // The scp-like form: `[user@]host:path`, where the host has no slash.
  const scp = /^(?:[^@/\s]+@)?[^:/\s]+:(?!\/\/)(.+)$/.exec(text);
  if (scp === null || /^[a-z]:[\\/]/i.test(text)) return null;
  return lastTwo(scp[1] ?? "");
}

/**
 * The repository a command line's `-R`/`--repo` names, else the one a
 * positional `https://HOST/OWNER/REPO` (or a page under it, such as
 * `…/pull/N`) argument names;
 * `null` when it names none (a gist URL is a gist, not a repository). The positional arguments are those left when
 * the flags and their values are skipped, so a URL inside `--body` is
 * content, and a `gh api` URL is a route, never a repository page.
 */
export function repoFlag(args: readonly string[]): string | null {
  const positional: string[] = [];
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (VALUED.has(arg) || TEXT_VALUED.has(arg)) i += 1;
    else if (isRepoFlag(arg))
      return repoOfName(repoFlagValue(arg, args[i + 1]));
    else if (!arg.startsWith("-")) positional.push(arg);
  }
  return args[0] === "api" || args[0] === "gist"
    ? null
    : positionalUrlRepo(positional);
}

/** Whether `arg` is `-R`, `--repo`, or either with its value attached. */
function isRepoFlag(arg: string): boolean {
  return arg.startsWith("-R") || arg === "--repo" || arg.startsWith("--repo=");
}

/** The value of the repository flag `arg`: attached to it, else the next word. */
function repoFlagValue(
  arg: string,
  next: string | undefined,
): string | undefined {
  if (arg === "-R" || arg === "--repo") return next;
  return arg.startsWith("--repo=")
    ? arg.slice(7)
    : arg.slice(2).replace(/^=/, "");
}

/** The repository the first positional repository or repository-page URL of `positional` names; `null` when there is none. */
function positionalUrlRepo(positional: readonly string[]): string | null {
  for (const arg of positional) {
    const match = /^https?:\/\/[^/]+\/([^/?#]+)\/([^/?#]+)(?:[/?#]|$)/i.exec(
      arg,
    );
    if (match !== null) return lastTwo(`${match[1]}/${match[2]}`);
  }
  return null;
}

/** The repository a `gh api` route under `repos/<owner>/<repo>` names; `null` for any other run. */
export function apiRepo(args: readonly string[]): string | null {
  if (args[0] !== "api") return null;
  const match = /^repos\/([^/]+)\/([^/]+)/.exec(apiRoute(args));
  return match === null ? null : lastTwo(`${match[1]}/${match[2]}`);
}

/** The most directories whose remote this process keeps an answer for. */
const ORIGINS_KEPT = 256;

/** How long a read of a directory's remote is reused, so a changed remote is read again. */
const ORIGIN_TTL_MS = 30_000;

/** What this process read of a directory's repository, for the Git environment used. */
const origins = new Map<string, { repo: string | null; at: number }>();

/** One local `git` read in `dir`: its stdout, or `null` when the read failed (a spawn error, a timeout), which is not an absence. */
function gitRead(
  dir: string,
  argv: readonly string[],
  env: Env = process.env,
): string | null {
  try {
    const git = gitExecutable(env);
    if (git === null) return null;
    // Scrubbed of the variables that point git at another repository, so
    // the answer is about the directory asked about. The base environment is
    // the caller's, so an in-process invocation's `HOME`/`XDG_CONFIG_HOME`
    // select the config files this read sees.
    const read = spawnSync(git, ["-C", dir, ...argv], {
      env: gitIdentityEnv(env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: ORIGIN_DEADLINE_MS,
      windowsHide: true,
    });
    if (read.error !== undefined || typeof read.stdout !== "string")
      return null;
    // Exit 1 is git's own "no such value" (a `config` key, say);
    // anything else is a failed read.
    return read.status === 0 || read.status === 1 ? read.stdout : null;
  } catch (error) {
    swallow(error, "a directory whose remote cannot be read addresses none");
    return null;
  }
}

/** One local `git config` read of `dir`: its stdout, or `null` when the read failed (a spawn error, a timeout), which is not an absence. */
function gitConfig(
  dir: string,
  args: readonly string[],
  env: Env = process.env,
): string | null {
  return gitRead(dir, ["config", ...args], env);
}

/**
 * The asynchronous `gitConfig`: one local `git config` read that never blocks
 * the event loop, and that `opts.signal` cancels or `opts.deadlineAt` bounds.
 * `null` for a failed, timed-out or cancelled read, exactly as the
 * synchronous form reports a failed one.
 */
function gitReadAsync(
  dir: string,
  args: readonly string[],
  env: Env,
  opts: OriginReadOptions,
): Promise<string | null> {
  const remainingMs =
    opts.deadlineAt === undefined
      ? ORIGIN_DEADLINE_MS
      : Math.min(ORIGIN_DEADLINE_MS, opts.deadlineAt - currentMs());
  if (remainingMs <= 0 || opts.signal?.aborted === true)
    return Promise.resolve(null);
  const git = gitExecutable(env);
  if (git === null) return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawnCommand>;
    const windows = windowsProcessLifecycle(env);
    const detached = !windows.enabled;
    try {
      child = spawnCommand([git, "-C", dir, ...args], {
        env: windows.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached,
      });
    } catch (error) {
      windows.dispose();
      swallow(error, "a directory whose remote cannot be read addresses none");
      return resolve(null);
    }
    windows.bind(child, detached);
    // A cancelled or timed-out probe kills the whole process tree on both
    // POSIX (detached process group + descendants) and Windows (verified
    // process-tree termination), not only the immediate `git` wrapper.
    const killTree = (): void => {
      windows.signal(child, detached, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      // Tree verification retains its registry until it settles. A slow
      // process-table read must not extend the caller's deadline.
      windows.finish(() => undefined);
      resolve(value);
    };
    const onAbort = (): void => {
      killTree();
      finish(null);
    };
    const chunks: string[] = [];
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => void chunks.push(chunk));
    timer = setTimeout(() => {
      killTree();
      finish(null);
    }, remainingMs);
    timer.unref?.();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      // Exit 1 is git's "no such key"; anything else is a failed read.
      finish(code === 0 || code === 1 ? chunks.join("") : null);
    });
  });
}

/**
 * The repository the client addresses for an unqualified command in `dir`:
 * the remote `gh repo set-default` chose (`remote.<name>.gh-resolved`),
 * else the `origin` remote; `null` when there is none or it cannot be read.
 * A successful read is reused for a short while; a failed one is not kept.
 *
 * The read is of `dir`'s whole effective configuration — the global layer
 * and a linked worktree's included — as `gh` itself reads it, since every
 * caller mirrors the answer `gh` would give for a run in `dir`: enrollment
 * and the hub's reads resolve the machine's checkout, and quote-owner
 * attribution resolves the run's own working directory.
 */
export function originRepo(dir: string): string | null {
  const at = resolve(dir);
  const known = origins.get(at);
  if (known !== undefined && currentMs() - known.at < ORIGIN_TTL_MS)
    return known.repo;
  const repo = readOriginRepo(at);
  return repo === null ? null : keep(at, repo);
}

/**
 * The repository a configured checkout `dir` addresses, saying which of the
 * two nulls `originRepo` folds together: `null` for a checkout whose
 * remote names no repository (a checkout that names no remote at all
 * included), and `unreadable` when the checkout cannot be read — it was
 * moved, unmounted or replaced, or its directory is now inside another
 * checkout, whose remote would otherwise pass for it. A caller that holds
 * what a change names back to the next probe asks which, so a checkout it
 * could not read never reads as one that addresses nothing.
 */
export function originRepoOutcome(
  dir: string,
): Outcome<string | null, "unreadable"> {
  return readOriginRepoOutcome(resolve(dir));
}

/**
 * The repository the client addresses in `dir` read from this invocation's
 * Git context: no reuse of an earlier answer, so a changed remote or
 * `gh repo set-default` is seen at once. `null` when the read cannot be
 * faithful — no remote, an unreadable one, an environment that moves Git's
 * repository or configuration discovery, or a read the deadline or signal
 * cancelled — so the caller can leave the command to `gh` itself.
 *
 * The probes are asynchronous and bounded by `opts`, so a caller running
 * inside an in-process CLI scope does not block its event loop (or outlive
 * its deadline) while it resolves `{owner}`/`{repo}`.
 */
export async function originRepoFresh(
  dir: string,
  env: Record<string, string | undefined> = process.env,
  opts: OriginReadOptions = {},
): Promise<string | null> {
  if (gitConfigEnvOverride(env)) return null;
  return readOriginRepoAsync(resolve(dir), gitIdentityEnv(env), opts);
}

/** Bounds one fresh origin read: either cancels it, or gives the whole read one epoch deadline. */
export interface OriginReadOptions {
  signal?: AbortSignal;
  /** Epoch milliseconds; each git probe gets only what remains of it. */
  deadlineAt?: number;
}

/** The `gh-resolved` remote chosen in a `git config` answer, and the remote to fall back to. */
function resolvedRemote(resolved: string): {
  repo: string | null;
  remote: string;
} {
  let remote = "origin";
  let repo: string | null = null;
  for (const line of resolved.split("\n")) {
    const match = /^remote\.(.+)\.gh-resolved\s+(\S+)/.exec(line);
    if (match === null) continue;
    // `git config --get-regexp` lists a key once per layer, lowest
    // precedence first, and its effective value is the last one: a
    // checkout's own `gh-resolved` overrides the global layer's.
    remote = match[1] ?? remote;
    repo = match[2] === "base" ? null : repoOfName(match[2]);
  }
  return { repo, remote };
}

/**
 * One uncached read of the repository `at` addresses: the resolved remote,
 * else `origin`, of `at`'s whole effective configuration — the global
 * layer and a linked worktree's included, as `gh` reads it. Its two nulls
 * stay apart: `null` for a checkout whose remote names no repository, and
 * `unreadable` for a read it could not make.
 */
function readOriginRepoConfig(
  at: string,
  env: Record<string, string | undefined> = process.env,
): Outcome<string | null, "unreadable"> {
  const resolved = gitConfig(
    at,
    ["--includes", "--get-regexp", "^remote\\..*\\.gh-resolved$"],
    env,
  );
  if (resolved === null)
    return failed("unreadable", `${at}: the remote could not be read`);
  const { repo, remote } = resolvedRemote(resolved);
  if (repo !== null) return ok(repo);
  const url = gitConfig(
    at,
    ["--includes", "--get", `remote.${remote}.url`],
    env,
  );
  return url === null
    ? failed("unreadable", `${at}: the remote could not be read`)
    : ok(repoOfRemote(url));
}

/** `readOriginRepoConfig` with its failed read folded into `null`, as `originRepo` answers. */
function readOriginRepo(
  at: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const repo = readOriginRepoConfig(at, env);
  return repo.ok ? repo.value : null;
}

/**
 * One uncached read of the repository the configured checkout `at`
 * addresses, that says which of its two nulls it is: `null` for a checkout
 * whose remote names no repository, and `unreadable` for one it could not
 * read.
 *
 * The checkout is verified before it is read, since git's discovery walks
 * up for one: a directory that lost its `.git` while it remains inside
 * another checkout answers for that repository, whose change would then
 * read as covered while its own wake is skipped.
 */
function readOriginRepoOutcome(
  at: string,
  env: Record<string, string | undefined> = process.env,
): Outcome<string | null, "unreadable"> {
  const prefix = gitRead(at, ["rev-parse", "--show-prefix"], env);
  if (prefix === null)
    return failed("unreadable", `${at}: the checkout could not be read`);
  if (prefix.trim() !== "")
    return failed(
      "unreadable",
      `${at}: Git finds the repository above it, so the checkout could not be read`,
    );
  return readOriginRepoConfig(at, env);
}

/**
 * The asynchronous twin of `readOriginRepo`, sharing its parsing and bounds
 * over the invocation's whole configuration — the global layer and a linked
 * worktree's included, as `gh` itself reads it — since it answers for the
 * run's own working directory, which may be any directory of its checkout.
 */
async function readOriginRepoAsync(
  at: string,
  env: Record<string, string | undefined>,
  opts: OriginReadOptions,
): Promise<string | null> {
  const resolved = await gitReadAsync(
    at,
    ["config", "--includes", "--get-regexp", "^remote\\..*\\.gh-resolved$"],
    env,
    opts,
  );
  if (resolved === null) return null;
  const { repo, remote } = resolvedRemote(resolved);
  if (repo !== null) return repo;
  const url = await gitReadAsync(
    at,
    ["config", "--includes", "--get", `remote.${remote}.url`],
    env,
    opts,
  );
  return url === null ? null : repoOfRemote(url);
}

/** Remember `repo` as the answer for `at`, dropping the oldest entry past the bound. */
function keep(at: string, repo: string | null): string | null {
  origins.delete(at);
  origins.set(at, { repo, at: currentMs() });
  if (origins.size > ORIGINS_KEPT) {
    const oldest = origins.keys().next().value;
    if (oldest !== undefined) origins.delete(oldest);
  }
  return repo;
}

/**
 * The repository a run of `gh` with `args`, `env` and working directory
 * `cwd` (the process's when left out) addresses, for the client's stored
 * login; `null` for a token in the environment or a run that addresses none.
 *
 * `origin` supplies the local-read answer when the caller already resolved it
 * (the direct transport reads it asynchronously under its own deadline):
 * `undefined` falls back to the cached synchronous read, and `null` records
 * that the read found nothing so no probe is repeated.
 */
export function ghRunScope(
  args: readonly string[],
  env: Env,
  cwd?: string,
  origin?: string | null,
): string | null {
  if (githubToken(env) !== null) return null;
  return (
    repoFlag(args) ??
    apiRepo(args) ??
    repoOfName(env.GH_REPO) ??
    (origin === undefined ? originRepo(cwd ?? process.cwd()) : origin)
  );
}

/** Resolve the same scope with a cancellable Git probe when the call has bounds. */
export async function ghRunScopeForCall(
  args: readonly string[],
  env: Env,
  cwd: string | undefined,
  opts: OriginReadOptions,
): Promise<string | null> {
  const named = ghRunScope(args, env, cwd, null);
  if (named !== null || githubToken(env) !== null) return named;
  const at = resolve(cwd ?? process.cwd());
  // Git can consult configuration overrides, home directories and PATH
  // wrappers. Key by the entire invocation environment without retaining it.
  const entries = Object.entries(env).filter(
    ([, value]) => value !== undefined,
  );
  const key = createHash("sha256")
    .update(JSON.stringify([at, entries.sort()]))
    .digest("hex");
  const known = origins.get(key);
  if (known !== undefined && currentMs() - known.at < ORIGIN_TTL_MS)
    return known.repo;
  const repo = await readOriginRepoAsync(at, env, opts);
  return repo === null ? null : keep(key, repo);
}

/**
 * The key a stored login's owner is kept under for the repository `scope`:
 * the credential's own key when the run has no scope, so a mapping kept
 * before scopes existed keeps being read.
 */
export function scopedCredential(
  credential: string,
  scope: string | null | undefined,
): string {
  return scope == null
    ? credential
    : credentialKey("github", `${credential}#repo:${scope}`);
}
