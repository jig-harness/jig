import { definedFields } from "../../../../plugin/shared/defined-fields.ts";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { gitConfigEnvOverride } from "../../../../plugin/shared/git-env.ts";
import {
  revalidated,
  validatorCache,
} from "../../../../plugin/shared/outbound/cache.ts";
/**
 * Cheap reads for polling loops.
 *
 * GitHub's GraphQL bucket is 5,000 points/hour per token, and every `gh pr
 * view` / `gh pr checks` / `gh repo view` spends from it. A polling loop pays
 * that cost on every tick whether or not anything changed, and one token backs
 * every driver, worktree and agent on the machine — so a handful of parallel
 * drives exhaust it (measured: ~4,200 points/hour against a 5,000 bucket).
 *
 * The tools below are all additive to the GraphQL reads they sit beside:
 *
 *   `ghConditionalGet`   REST GET with a persisted ETag. GitHub answers an
 *                        unchanged resource `304 Not Modified`, which does not
 *                        count against the primary rate limit — so polling an
 *                        idle PR is free after the first read.
 *   `readPrLiveness`     PR state + head SHA over that REST read. The mapping is
 *                        trivial (open/closed/merged), which is why it can
 *                        replace `gh pr view --json state,headRefOid` outright.
 *   `checkSignalsUnchanged`
 *                        A CHANGE DETECTOR for the checks a PR carries, not a
 *                        replacement for `gh pr checks`. The verdict stays with
 *                        `gh pr checks` (its bucket logic is not reimplemented
 *                        here on purpose: a REST misclassification would read as
 *                        a false convergence). The detector only lets a caller
 *                        skip re-asking while nothing has moved.
 *   `cachedRepoView`     Memoises the raw output of a successful `gh repo view`
 *                        across processes; owner/name never changes for a clone.
 *   `ghObservedSlurp`    What `gh api --paginate --slurp` prints, read as an
 *                        observation: every page revalidated with its ETag,
 *                        and one reading per resource within an evaluation
 *                        (`withObservedEvaluation`). See
 *                        `outbound/observed-pages.ts`.
 *
 * A field-rich read can ride `ghConditionalGet` too, provided every value a
 * guard compares comes from the same source: drive-pr's status snapshot reads
 * state, draft, head, base and mergeability from one REST pull document, and
 * its terminal recheck reads that same document again, so no comparison spans
 * REST and GraphQL. Review threads have no REST form and stay GraphQL.
 *
 * `{owner}/{repo}` in a path is expanded by `gh` itself from the local remotes,
 * `$GH_REPO` and `gh repo set-default` — the same resolution `gh repo view`
 * performs, with no API call. The cache key therefore has to carry that
 * identity (`repoScope`), or two clones of different repositories would share
 * the literal string `{owner}/{repo}`. It carries the credential the call
 * sends too (its hashed key, `outbound/github-credential.ts`), so an answer
 * one credential may read is never handed to another, even of the same user.
 *
 * FAIL CLOSED. Every failure — an unreadable cache entry, an unparseable
 * response, a 304 with nothing cached — degrades to "no answer", which every
 * caller already treats as INDETERMINATE and retries. A cache problem can only
 * make a poll cost more, never make it wrong.
 *
 * The cache implementation accepts its process transport. Each skill keeps
 * its own deadline and cancellation behavior while sharing cache publication.
 *
 * Cache: `$JIG_GH_CACHE_DIR`, else `~/.cache/jig/gh-cache`. One small file
 * per (repo scope, request), overwritten in place, pruned to a bound — the
 * drive-pr state-dir lesson: an unbounded directory of tiny files is a
 * cost of its own; an entry a `304` revalidates counts as used, so pruning
 * removes the entries least recently written or reused first.
 * `JIG_GH_CACHE=off` disables it. Under `NODE_ENV=test`
 * (which `bun test` sets) it is off unless a directory is given explicitly, so
 * a suite that forgets to isolate itself runs uncached rather than reading a
 * neighbour's answer.
 */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import {
  DEFAULT_ENTRIES,
  type EntryLimit,
  entryFile,
  readJsonFile,
  touchFile,
  writeJsonFile,
} from "./gh-cache-storage.ts";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ghCall as defaultGhCall,
  ghCallTimeoutSeconds,
  git as defaultGit,
  type RunResult,
} from "../../../../plugin/shared/proc.ts";
import { githubCredential } from "../../../../plugin/shared/outbound/github-credential.ts";
import type { OutboundFailure } from "../../../../plugin/shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../plugin/shared/outbound/github.ts";
import {
  createObservedPages,
  namedRepository,
} from "./outbound/observed-pages.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";

export { withObservedEvaluation } from "./outbound/observed-pages.ts";

export interface CallContext {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /**
   * Whole seconds this read may spend in total: the local `git` reads that
   * resolve the scope AND the API call share it, so a caller that owns a
   * wall-clock budget (drive-status's `--timeout`) is not handed a read that
   * can outlive it. Once it is spent no further stage starts (the read fails
   * closed); a stage already running is bounded by what was left when it began,
   * rounded up to whole seconds. Omitted: only the per-call defaults apply.
   */
  timeoutSec?: number;
  /** Stops local scope probes and the resulting forge read when cancelled. */
  signal?: AbortSignal;
  /**
   * Which read this is, sent as an `X-Drive-Pr-Caller` request header. GitHub
   * ignores it; it exists so a test double for `gh` can tell two callers of the
   * same endpoint apart by their argv instead of inferring it from call order
   * or timing, which no fixture can make sound (a poll that returns early
   * leaves no trace of which read came next). Not part of the cache identity.
   */
  caller?: string;
  /**
   * The repository a path names itself (`repos/<owner>/<name>/…`, no
   * `{owner}/{repo}`): the cache is then scoped to the host, that repository
   * and the credential alone, with no local `git` read, so a caller outside
   * any checkout still revalidates what it read.
   */
  repository?: string;
  /**
   * A full read: no validator is sent, so the answer is a whole document
   * (`changed: true`), never a `304`, and it replaces the kept reading. For a
   * caller whose conditional read failed or came back unusable, which must
   * not take a kept reading for the resource's current state.
   */
  unconditional?: boolean;
}

export type ConditionalGet =
  | { ok: true; changed: boolean; body: string }
  | {
      ok: false;
      reason: string;
      budgetSpent?: true;
      /** The failure's class, where the request was sent and answered as one (`outbound/github.ts`). */
      failure?: OutboundFailure;
    };

export type PrLiveness =
  | { ok: true; state: "OPEN" | "CLOSED" | "MERGED"; head: string }
  | Extract<ConditionalGet, { ok: false }>;

const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_GIT_POINTER_BYTES = 4096;
const REPO_SCOPE_CACHE_MAX = 64;

function readBoundedFile(path: string, maxBytes: number): string | null {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch (err) {
    swallow(err, "repoScope fingerprint falls back on unreadable git file");
    return null;
  }
}

function statSignature(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "missing" : "unreadable";
  }
}

function resolveGitFileDirs(
  dir: string,
  dotGit: string,
): { gitDir: string; commonDir: string; pointer: string } | null {
  const pointer = readBoundedFile(dotGit, MAX_GIT_POINTER_BYTES);
  const match = pointer === null ? null : /^gitdir:\s*(.+?)\r?$/m.exec(pointer);
  if (match === null || !match[1]) return null;
  const gitDir = resolve(dir, match[1].trim());
  const commonRaw = readBoundedFile(
    join(gitDir, "commondir"),
    MAX_GIT_POINTER_BYTES,
  );
  const commonDir =
    commonRaw !== null && commonRaw.trim() !== ""
      ? resolve(gitDir, commonRaw.trim())
      : gitDir;
  return { gitDir, commonDir, pointer: pointer ?? "" };
}

function inspectDotGit(dir: string):
  | {
      found: true;
      dirs: { gitDir: string; commonDir: string; pointer: string } | null;
    }
  | { found: false } {
  const dotGit = join(dir, ".git");
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory()) {
      return {
        found: true,
        dirs: { gitDir: dotGit, commonDir: dotGit, pointer: "" },
      };
    }
    if (st.isFile()) {
      return { found: true, dirs: resolveGitFileDirs(dir, dotGit) };
    }
    return { found: true, dirs: null };
  } catch (err) {
    swallow(err, "repoScope walk continues to parent when .git is absent");
    return { found: false };
  }
}

function locateGitDirs(
  startDir: string,
): { gitDir: string; commonDir: string; pointer: string } | null {
  let dir = resolve(startDir);
  while (true) {
    const step = inspectDotGit(dir);
    if (step.found) return step.dirs;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readOptionalWorktreeConfig(gitDir: string): string | null {
  const worktreePath = join(gitDir, "config.worktree");
  if (statSignature(worktreePath) === "missing") return "";
  return readBoundedFile(worktreePath, MAX_GIT_CONFIG_BYTES);
}

/** A user-level config file's contents: "" when absent, null when present but unreadable. */
function readUserGitConfig(path: string): string | null {
  if (statSignature(path) === "missing") return "";
  return readBoundedFile(path, MAX_GIT_CONFIG_BYTES);
}

/** A user's global and XDG Git config paths: "" where the environment names no home. */
function userGitConfigPaths(env: Record<string, string | undefined>): {
  global: string;
  xdg: string;
} {
  const home = env.HOME || homedir();
  const xdg =
    env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ""
      ? join(env.XDG_CONFIG_HOME, "git", "config")
      : home
        ? join(home, ".config", "git", "config")
        : "";
  return { global: home ? join(home, ".gitconfig") : "", xdg };
}

function userGitConfigs(env: Record<string, string | undefined>): {
  global: { path: string; text: string };
  xdg: { path: string; text: string };
} | null {
  const { global: globalPath, xdg: xdgPath } = userGitConfigPaths(env);
  const global = globalPath === "" ? "" : readUserGitConfig(globalPath);
  const xdg = xdgPath === "" ? "" : readUserGitConfig(xdgPath);
  if (global === null || xdg === null) return null;
  return {
    global: { path: globalPath, text: global },
    xdg: { path: xdgPath, text: xdg },
  };
}

const MAX_INCLUDE_FILES = 64;
const MAX_INCLUDE_DEPTH = 8;

function resolveIncludePath(
  raw: string,
  dir: string,
  home: string,
): string | null {
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value === "") return null;
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  // Another user's home, `~user/…`, is not resolved here; bypass instead.
  if (value.startsWith("~")) return null;
  return resolve(dir, value);
}

interface ConfigSection {
  header: string | null;
  lines: string[];
}

/** Split config text into its top-level lines and its `[section]` blocks. */
function configSections(text: string): ConfigSection[] {
  const sections: ConfigSection[] = [{ header: null, lines: [] }];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[\s*([^\s\]]+)(?:\s+"[^"]*")?\s*\]$/.exec(line);
    if (header !== null) {
      sections.push({ header: header[1] ?? "", lines: [] });
      continue;
    }
    sections[sections.length - 1]?.lines.push(line);
  }
  return sections;
}

/**
 * The `path` values of a config section whose line `valueAt` reads, or null
 * when one names a path that cannot be resolved; an empty list means the
 * section holds no such line.
 */
function sectionPaths(
  section: ConfigSection,
  dir: string,
  home: string,
  valueAt: (line: string) => string | null,
): string[] | null {
  const paths: string[] = [];
  for (const line of section.lines) {
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const value = valueAt(line);
    if (value === null) continue;
    const resolved = resolveIncludePath(value, dir, home);
    if (resolved === null) return null;
    paths.push(resolved);
  }
  return paths;
}

/** The `path` values of an `[include]`/`[includeIf …]` section, or null when it names none. */
function includeSectionPaths(
  section: ConfigSection,
  dir: string,
  home: string,
): string[] | null {
  const paths = sectionPaths(section, dir, home, (line) => {
    const pair = /^path\s*=\s*(.+)$/i.exec(line);
    return pair === null ? null : (pair[1] ?? "");
  });
  return paths === null || paths.length === 0 ? null : paths;
}

/** The top-level `include.path`/`includeIf.<cond>.path` values of a config text. */
function inlineIncludePaths(
  section: ConfigSection,
  dir: string,
  home: string,
): string[] | null {
  return sectionPaths(section, dir, home, (line) => {
    const match = /^include(?:if\.[^.=\s]+)?\.path\s*=\s*(.+)$/i.exec(line);
    return match === null ? null : (match[1] ?? "");
  });
}

/**
 * The paths config text loads through `include`/`includeIf`, resolved as git
 * resolves them (a relative value against the including file's directory).
 * `null` when a directive cannot be read exactly, so the caller bypasses
 * memoisation rather than fingerprint a partial set.
 */
function includePathsIn(
  text: string,
  dir: string,
  home: string,
): string[] | null {
  const paths: string[] = [];
  for (const section of configSections(text)) {
    if (section.header === null) {
      const inline = inlineIncludePaths(section, dir, home);
      if (inline === null) return null;
      paths.push(...inline);
      continue;
    }
    if (!/^include(?:if)?$/i.test(section.header)) continue;
    const included = includeSectionPaths(section, dir, home);
    if (included === null) return null;
    paths.push(...included);
  }
  return paths;
}

/**
 * The bytes of every file the given config texts include, recursively. An
 * edit to an included remote or `gh-resolved` value changes none of the
 * including files, so their contents must join the fingerprint. `null` when
 * a dependency is unreadable or the set grows past its bounds.
 */
function includeDependencyBytes(
  roots: readonly { text: string; dir: string }[],
  home: string,
): string | null {
  const seen = new Set<string>();
  const parts: string[] = [];
  const visit = (text: string, dir: string, depth: number): boolean => {
    const paths = includePathsIn(text, dir, home);
    if (paths === null) return false;
    for (const path of paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      if (seen.size > MAX_INCLUDE_FILES || depth > MAX_INCLUDE_DEPTH) {
        return false;
      }
      if (statSignature(path) === "missing") {
        parts.push(`${path}\0missing`);
        continue;
      }
      const content = readBoundedFile(path, MAX_GIT_CONFIG_BYTES);
      if (content === null) return false;
      parts.push(`${path}\0${content}`);
      if (!visit(content, dirname(path), depth + 1)) return false;
    }
    return true;
  };
  for (const root of roots) {
    if (!visit(root.text, root.dir, 0)) return null;
  }
  return parts.join("\0");
}

function gitConfigFingerprint(
  cwd: string,
  env: Record<string, string | undefined>,
): string | null {
  if (gitConfigEnvOverride(env)) return null;
  const dirs = locateGitDirs(cwd);
  if (dirs === null) return null;
  const configBytes = readBoundedFile(
    join(dirs.commonDir, "config"),
    MAX_GIT_CONFIG_BYTES,
  );
  if (configBytes === null) return null;
  const worktreeBytes = readOptionalWorktreeConfig(dirs.gitDir);
  if (worktreeBytes === null) return null;
  const user = userGitConfigs(env);
  if (user === null) return null;
  const home = env.HOME || homedir();
  const includeBytes = includeDependencyBytes(
    [
      { text: configBytes, dir: dirs.commonDir },
      { text: worktreeBytes, dir: dirs.gitDir },
      { text: user.global.text, dir: dirname(user.global.path) },
      {
        text: user.xdg.text,
        dir: user.xdg.path === "" ? home : dirname(user.xdg.path),
      },
    ],
    home,
  );
  if (includeBytes === null) return null;
  return createHash("sha256")
    .update(
      [
        dirs.gitDir,
        dirs.commonDir,
        dirs.pointer,
        configBytes,
        worktreeBytes,
        user.global.text,
        user.xdg.text,
        includeBytes,
      ].join("\0"),
    )
    .digest("hex");
}

/** Bind cache calls to the caller's deadline-aware process transport. */
export function createConditionalCache({
  ghCall,
  git,
  cacheDir,
  entries,
}: {
  ghCall: typeof defaultGhCall;
  git: typeof defaultGit;
  /** Where entries live instead of the environment's choice (`ghCacheDir`); `null` turns the cache off. */
  cacheDir?: () => string | null;
  /** How many entries the directory holds before pruning; `DEFAULT_ENTRIES` otherwise. */
  entries?: EntryLimit;
}) {
  const limit = entries ?? DEFAULT_ENTRIES;
  /** How long a cached `gh repo view` answer is trusted. The scope key already
   * invalidates on a remote / `set-default` / `$GH_REPO` change; this only bounds
   * an upstream rename that none of those can see. */
  const REPO_VIEW_TTL_MS = 6 * 60 * 60 * 1000;
  const ENTRY_VERSION = 1;
  /** Deadline for each local `git` read in `repoScope`; it runs ahead of every
   * cached read, so a stalled probe must not stall the polling loop. */
  const GIT_PROBE_TIMEOUT_SEC = 10;

  /** The cache directory, or null when caching is off. */
  function ghCacheDir(): string | null {
    if (cacheDir !== undefined) return cacheDir();
    if ((process.env.JIG_GH_CACHE ?? "") === "off") return null;
    const explicit = process.env.JIG_GH_CACHE_DIR ?? "";
    if (explicit !== "") return explicit;
    if (process.env.NODE_ENV === "test") return null;
    const home = process.env.HOME || homedir();
    if (!home) return null;
    return join(home, ".cache", "jig", "gh-cache");
  }

  /** Where a `gh` call will run: the same `cwd`/`env` the call itself gets. */

  /** Whole seconds left of `ctx.timeoutSec` at `startMs`; 0 once it is spent
   * (callers stop rather than start another stage), undefined when the caller set
   * no budget. Not floored: a floor of one second would let every later stage
   * start a fresh one-second operation and outlive the budget. */
  function budgetLeftSec(
    ctx: CallContext,
    startMs: number,
  ): number | undefined {
    if (ctx.timeoutSec === undefined) return undefined;
    return Math.max(
      0,
      Math.ceil(ctx.timeoutSec - (currentMs() - startMs) / 1000),
    );
  }

  interface GitScopeSnapshot {
    remotes: string;
    resolved: string;
  }
  const gitScopeCache = new Map<
    string,
    { fingerprint: string; snapshot: GitScopeSnapshot }
  >();
  const gitScopeInFlight = new Map<string, Promise<GitScopeSnapshot | null>>();

  function hashRepoScope(
    env: Record<string, string | undefined>,
    snapshot: GitScopeSnapshot,
  ): string | null {
    // A remote-less checkout is still identified when GH_REPO names the
    // repository `gh` will resolve `{owner}/{repo}` to.
    if (snapshot.remotes.trim() === "" && !env.GH_REPO) return null;
    // The credential, never its quota owner: two tokens of one user may
    // read different repositories, so neither reads the other's answers.
    return createHash("sha256")
      .update(
        [
          env.GH_HOST ?? "",
          env.GH_REPO ?? "",
          snapshot.remotes,
          snapshot.resolved,
          githubCredential(env),
        ].join("\n--\n"),
      )
      .digest("hex");
  }

  function rememberGitScope(
    cwdKey: string,
    fingerprint: string,
    snapshot: GitScopeSnapshot,
  ): void {
    gitScopeCache.delete(cwdKey);
    gitScopeCache.set(cwdKey, { fingerprint, snapshot });
    if (gitScopeCache.size > REPO_SCOPE_CACHE_MAX) {
      const oldest = gitScopeCache.keys().next().value;
      if (oldest !== undefined) gitScopeCache.delete(oldest);
    }
  }

  function canProbeGit(ctx: CallContext, startMs: number): boolean {
    return budgetLeftSec(ctx, startMs) !== 0 && !ctx.signal?.aborted;
  }

  function gitProbeOptions(ctx: CallContext, startMs: number) {
    return {
      stderr: "ignore" as const,
      ...definedFields({ cwd: ctx.cwd, env: ctx.env, signal: ctx.signal }),
      timeoutSec: Math.min(
        GIT_PROBE_TIMEOUT_SEC,
        budgetLeftSec(ctx, startMs) ?? GIT_PROBE_TIMEOUT_SEC,
      ),
    };
  }

  function isValidResolvedOutput(res: RunResult): boolean {
    return res.code === 0 || (res.code === 1 && res.stdout === "");
  }

  async function probeGitScope(
    ctx: CallContext,
    startMs: number,
  ): Promise<GitScopeSnapshot | null> {
    if (!canProbeGit(ctx, startMs)) return null;
    const remotes = await git(["remote", "-v"], gitProbeOptions(ctx, startMs));
    if (ctx.signal?.aborted || remotes.code !== 0) return null;
    if (!canProbeGit(ctx, startMs)) return null;
    const resolved = await git(
      ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"],
      gitProbeOptions(ctx, startMs),
    );
    if (ctx.signal?.aborted || !isValidResolvedOutput(resolved)) return null;
    return { remotes: remotes.stdout, resolved: resolved.stdout };
  }

  async function coalescedGitProbe(
    cwdKey: string,
    fingerprint: string,
    ctx: CallContext,
    startMs: number,
  ): Promise<GitScopeSnapshot | null> {
    const flightKey = `${cwdKey}\0${fingerprint}\0${ctx.timeoutSec ?? ""}`;
    let pending = gitScopeInFlight.get(flightKey);
    if (pending === undefined) {
      pending = probeGitScope(ctx, startMs).finally(() => {
        gitScopeInFlight.delete(flightKey);
      });
      gitScopeInFlight.set(flightKey, pending);
    }
    return pending;
  }

  async function resolveFingerprintedScope(
    cwdKey: string,
    fingerprint: string,
    ctx: CallContext,
    startMs: number,
  ): Promise<GitScopeSnapshot | null> {
    const hit = gitScopeCache.get(cwdKey);
    if (hit !== undefined && hit.fingerprint === fingerprint) {
      rememberGitScope(cwdKey, fingerprint, hit.snapshot);
      return hit.snapshot;
    }
    const snapshot =
      ctx.signal === undefined
        ? await coalescedGitProbe(cwdKey, fingerprint, ctx, startMs)
        : await probeGitScope(ctx, startMs);
    if (snapshot !== null) rememberGitScope(cwdKey, fingerprint, snapshot);
    return snapshot;
  }

  async function repoScope(ctx: CallContext = {}): Promise<string | null> {
    const env = ctx.env ?? process.env;
    const startMs = currentMs();
    if (!canProbeGit(ctx, startMs)) return null;
    const cwdKey = resolve(ctx.cwd ?? process.cwd());
    const fingerprint = gitConfigFingerprint(cwdKey, env);
    const snapshot =
      fingerprint !== null
        ? await resolveFingerprintedScope(cwdKey, fingerprint, ctx, startMs)
        : await probeGitScope(ctx, startMs);
    return snapshot === null ? null : hashRepoScope(env, snapshot);
  }

  /** The scope of a path that names its repository: the host, the repository and the credential. */
  function namedScope(ctx: CallContext, repository: string): string {
    const env = ctx.env ?? process.env;
    return createHash("sha256")
      .update(
        [
          env.GH_HOST ?? "",
          `named ${repository.toLowerCase()}`,
          githubCredential(env),
        ].join("\n--\n"),
      )
      .digest("hex");
  }

  interface ParsedResponse {
    status: number;
    etag: string;
    body: string;
  }

  /** Split `gh api -i` output: status line, headers, blank line, body. */
  function parseResponse(out: string): ParsedResponse | null {
    const gap = /\r?\n\r?\n/.exec(out);
    const head = gap ? out.slice(0, gap.index) : out;
    const body = gap ? out.slice(gap.index + gap[0].length) : "";
    const lines = head.split(/\r?\n/);
    const status = /^HTTP\/\S+\s+(\d{3})/.exec(lines[0] ?? "");
    if (!status) return null;
    let etag = "";
    for (const line of lines.slice(1)) {
      const m = /^etag:\s*(.+)$/i.exec(line);
      if (m) etag = (m[1] ?? "").trim();
    }
    return { status: Number.parseInt(status[1] ?? "0", 10), etag, body };
  }

  /**
   * GET a REST `path` (a `gh api` endpoint; `{owner}`/`{repo}` are expanded by
   * `gh`). `changed: false` means GitHub confirmed the cached body is current.
   */
  function ghConditionalGet(
    path: string,
    ctx: CallContext = {},
  ): Promise<ConditionalGet> {
    return conditional(path, ctx, true);
  }

  /**
   * Change detection only: like `ghConditionalGet`, but the response body is
   * NEVER kept on disk (an ETag alone answers "did it change?"), and `body` is ''
   * on a 304. For endpoints whose documents are large and whose contents the
   * caller does not read — the check-runs listing runs to hundreds of KB. Entries
   * live in their own namespace, so a caller that needs the body can never be
   * handed a body-less entry.
   */
  function ghConditionalProbe(
    path: string,
    ctx: CallContext = {},
  ): Promise<ConditionalGet> {
    return conditional(path, ctx, false);
  }

  /**
   * Change-detection ETags (`ghConditionalProbe`) live in THIS process only. A
   * probe answers "did it change since THIS caller last looked?", and a caller's
   * baseline is the verdict it read itself: through the shared disk cache another
   * process's ETag write would turn this caller's next 304 into a false "still
   * the verdict I hold". Keyed like the disk
   * entries, so caching off / an unresolvable scope still means "no baseline".
   */
  const probeBaselines = new Map<string, string>();

  /** Test seam: forget every in-process probe baseline. */
  function resetProbeBaselines(): void {
    probeBaselines.clear();
  }

  async function resolveCacheEntryFile(
    dir: string | null,
    path: string,
    request: string,
    ctx: CallContext,
  ): Promise<string | null> {
    if (dir === null) return null;
    const explicitRepo = ctx.repository ?? namedRepository(path) ?? undefined;
    const scope =
      explicitRepo !== undefined
        ? namedScope(ctx, explicitRepo)
        : await repoScope(ctx);
    return scope !== null ? entryFile(dir, scope, request) : null;
  }

  async function conditional(
    path: string,
    ctx: CallContext,
    keepBody: boolean,
  ): Promise<ConditionalGet> {
    const startMs = currentMs();
    // Distinct request identity per mode: the entry key AND the in-entry guard.
    const request = keepBody ? path : `etag-only ${path}`;
    const dir = ghCacheDir();
    const file = await resolveCacheEntryFile(dir, path, request, ctx);

    let cached: { etag: string; body: string } | null = null;
    if (ctx.unconditional === true) {
      // No validator: a 304 cannot be asked for, and one that comes back
      // anyway finds nothing cached and fails closed below.
    } else if (file !== null && !keepBody) {
      const etag = probeBaselines.get(file);
      if (etag !== undefined) cached = { etag, body: "" };
    } else if (file !== null) {
      cached = validatorCache({
        get: readJsonFile,
        set: (key, value) => {
          if (dir !== null) writeJsonFile(dir, key, value, limit);
        },
      }).get(file, request);
    }

    const left = budgetLeftSec(ctx, startMs);
    if (left === 0) {
      return {
        ok: false,
        reason: `gh api ${path}: caller budget exhausted`,
        budgetSpent: true,
      };
    }
    const r = await ghCall(
      [
        "api",
        "-i",
        ...(cached ? ["-H", `If-None-Match: ${cached.etag}`] : []),
        ...(ctx.caller ? ["-H", `X-Drive-Pr-Caller: ${ctx.caller}`] : []),
        path,
      ],
      {
        ...definedFields({ cwd: ctx.cwd, env: ctx.env, timeoutSec: left }),
      },
    );
    // A request the shared budget held was never sent: say so, not that
    // its (absent) answer did not parse.
    if (r.held !== undefined)
      return {
        ok: false,
        reason: `gh api ${path} was not sent: ${r.held.reason}`,
        failure: r.held,
      };
    const failure = ghRunFailure(r, currentMs() - startMs);
    const classed = failure === null ? {} : { failure };
    if (r.timedOut)
      return { ok: false, reason: `gh api ${path} timed out`, ...classed };
    if (r.bufferExceeded) {
      return {
        ok: false,
        reason: `gh api ${path} output exceeded the buffer`,
        ...classed,
      };
    }
    const parsed = parseResponse(r.stdout);
    if (parsed === null) {
      return {
        ok: false,
        reason: `gh api ${path}: unparseable response (exit ${r.code})`,
        ...classed,
      };
    }
    // `gh api` exits 1 on a 304 ("gh: HTTP 304"), so the status line — not the
    // exit code — is what decides; any other answer reads only on exit 0.
    const read =
      parsed.status === 304 || r.code === 0
        ? revalidated(parsed.status, parsed.etag, parsed.body, cached)
        : null;
    if (read !== null && !read.ok)
      return { ok: false, reason: `gh api ${path}: 304 with nothing cached` };
    if (read?.ok === true && !read.value.changed) {
      // A reused entry is a used one: pruning removes the oldest first.
      if (file !== null && keepBody) touchFile(file);
      return { ok: true, changed: false, body: read.value.body };
    }
    if (read?.ok === true) {
      if (file !== null && !keepBody) {
        if (parsed.etag !== "") probeBaselines.set(file, parsed.etag);
        else probeBaselines.delete(file);
      } else if (file !== null && dir !== null && read.value.keep !== null) {
        validatorCache({
          get: readJsonFile,
          set: (key, value) => writeJsonFile(dir, key, value, limit),
        }).set(file, request, read.value.keep.etag, read.value.keep.body);
      }
      return { ok: true, changed: true, body: read.value.body };
    }
    return {
      ok: false,
      reason: `gh api ${path}: HTTP ${parsed.status} (exit ${r.code})`,
      ...classed,
    };
  }

  /**
   * A PR's state and head SHA — the values `gh pr view --json
   * state,headRefOid` reports, over a conditional REST read. `head` is '' when
   * GitHub's document carries no usable SHA. Only for a numeric PR: a URL or
   * branch argument has no REST path here and stays with `gh pr view`.
   */
  async function readPrLiveness(
    pr: string,
    ctx: CallContext = {},
  ): Promise<PrLiveness> {
    if (!/^\d+$/.test(pr)) return { ok: false, reason: "PR is not a number" };
    const r = await ghConditionalGet(`repos/{owner}/{repo}/pulls/${pr}`, ctx);
    if (!r.ok) return r;
    let j: {
      state?: unknown;
      merged?: unknown;
      head?: { sha?: unknown } | null;
    };
    try {
      const parsed: unknown = JSON.parse(r.body);
      // `null`, an array or a scalar is valid JSON but not a pull document.
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        return { ok: false, reason: `pulls/${pr}: response is not an object` };
      }
      j = parsed as typeof j;
    } catch {
      return { ok: false, reason: `pulls/${pr}: unparseable JSON` };
    }
    // An absent or malformed head is reported as '' rather than failing the read:
    // state and head were independent reads before, callers that need the head
    // already treat '' as "cannot resolve it" (a round is not counted, the checks
    // gate does not run), and a state that IS readable should not be discarded
    // because a field beside it is not.
    const sha = j.head?.sha;
    const head =
      typeof sha === "string" && /^[0-9a-f]{40,64}$/.test(sha) ? sha : "";
    // `merged` only refines a recognised state: a document with no readable
    // `state` is not a pull document we can vouch for, merged flag or not.
    if (j.state !== "open" && j.state !== "closed") {
      return { ok: false, reason: `pulls/${pr}: unrecognised state` };
    }
    if (j.merged === true) return { ok: true, state: "MERGED", head };
    return { ok: true, state: j.state === "open" ? "OPEN" : "CLOSED", head };
  }

  /**
   * `true` ONLY when GitHub confirmed that neither the check runs nor the
   * commit statuses on `sha` changed since this same cache last read them.
   * Anything else — a change, an error, caching off, a first read — is `false`,
   * i.e. "go and read authoritatively". Both endpoints are always queried so
   * both ETags stay fresh.
   *
   * A change detector, not a source of truth: pages beyond the first hundred
   * runs are not watched, which is why the caller must still bound how long it
   * trusts an unchanged answer.
   */
  async function checkSignalsUnchanged(
    sha: string,
    ctx: CallContext = {},
  ): Promise<boolean> {
    if (!/^[0-9a-f]{40,64}$/.test(sha)) return false;
    const repo = ctx.repository ?? "{owner}/{repo}";
    const [runs, statuses] = await Promise.all([
      ghConditionalProbe(
        `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
        ctx,
      ),
      ghConditionalProbe(`repos/${repo}/commits/${sha}/status`, ctx),
    ]);
    return runs.ok && !runs.changed && statuses.ok && !statuses.changed;
  }

  /**
   * `gh repo view <args>`, answered from a cross-process cache when a previous
   * call with the SAME arguments succeeded for the same repository scope. Returns
   * the same `RunResult` a direct call would, so callers keep their own parsing
   * and error handling. Only a successful answer is ever cached.
   */
  async function cachedRepoView(
    args: string[],
    opts: CallContext & { stderr?: "pipe" | "inherit" | "ignore" } = {},
  ): Promise<RunResult> {
    const startMs = currentMs();
    const dir = ghCacheDir();
    const scope = dir === null ? null : await repoScope(opts);
    const request = `repo view ${JSON.stringify(args)}`;
    const file =
      dir !== null && scope !== null ? entryFile(dir, scope, request) : null;

    if (file !== null) {
      const e = readJsonFile(file);
      if (
        e !== null &&
        e.v === ENTRY_VERSION &&
        e.request === request &&
        typeof e.stdout === "string" &&
        e.stdout.trim() !== "" &&
        typeof e.at === "number" &&
        currentMs() - e.at < REPO_VIEW_TTL_MS
      ) {
        const hit: RunResult = {
          code: 0,
          stdout: e.stdout,
          stderr: "",
          timedOut: false,
          bufferExceeded: false,
          spawnFailed: false,
          stderrTail: "",
        };
        touchFile(file);
        return hit;
      }
    }

    // The scope probes above spent part of the caller's budget; the call gets
    // only what is left, and none at all once it is gone (fail closed, like
    // `conditional`).
    const left = budgetLeftSec(opts, startMs);
    if (left === 0) {
      return {
        code: 1,
        stdout: "",
        stderr: "gh repo view: caller budget exhausted",
        timedOut: true,
        bufferExceeded: false,
        spawnFailed: false,
        stderrTail: "gh repo view: caller budget exhausted",
      };
    }
    const r = await ghCall(["repo", "view", ...args], {
      ...opts,
      ...definedFields({ timeoutSec: left }),
    });
    if (
      file !== null &&
      dir !== null &&
      r.code === 0 &&
      !r.timedOut &&
      r.stdout.trim() !== ""
    ) {
      writeJsonFile(
        dir,
        file,
        {
          v: ENTRY_VERSION,
          request,
          stdout: r.stdout,
          at: currentMs(),
        },
        limit,
      );
    }
    return r;
  }

  const { ghObservedSlurp } = createObservedPages({
    ghCall,
    defaultTimeoutSec: ghCallTimeoutSeconds,
    cacheDir: ghCacheDir,
    // A path that names its repository is kept under it, with no `git` read.
    repoScope: (ctx) =>
      ctx.repository === undefined
        ? repoScope(ctx)
        : Promise.resolve(namedScope(ctx, ctx.repository)),
  });

  return {
    ghCacheDir,
    ghConditionalGet,
    ghConditionalProbe,
    ghObservedSlurp,
    resetProbeBaselines,
    readPrLiveness,
    checkSignalsUnchanged,
    cachedRepoView,
  };
}

export const {
  ghCacheDir,
  ghConditionalGet,
  ghConditionalProbe,
  ghObservedSlurp,
  resetProbeBaselines,
  readPrLiveness,
  checkSignalsUnchanged,
  cachedRepoView,
} = createConditionalCache({ ghCall: defaultGhCall, git: defaultGit });
