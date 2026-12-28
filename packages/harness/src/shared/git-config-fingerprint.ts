import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { gitConfigEnvOverride } from "../../../../plugin/shared/git-env.ts";

/** Bounds for reading and fingerprinting the local Git configuration. */
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_GIT_POINTER_BYTES = 4096;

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
    const header = /^\[\s*([^\s\]]+)(?:\s+"[^"]*")?\s*\](?:\s*[#;].*)?$/.exec(
      line,
    );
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

/** The local Git configuration fingerprint, including its includes and the branch an `includeIf "onbranch:…"` condition tests. */
export function gitConfigFingerprint(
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
  // `includeIf "onbranch:…"` conditions depend on the current branch, which
  // no config file names: a branch switch changes only HEAD.
  const head = readBoundedFile(
    join(dirs.gitDir, "HEAD"),
    MAX_GIT_POINTER_BYTES,
  );
  if (head === null) return null;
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
        head,
        user.global.text,
        user.xdg.text,
        includeBytes,
      ].join("\0"),
    )
    .digest("hex");
}
