export interface ProtectedPathRule {
  readonly exclude: boolean;
  matches(path: string): boolean;
}

const ROOT_PROTECTED_DIRS = new Set([".github", ".config"]);

const PROTECTED_DIRS = new Set([
  ".git",
  ".githooks",
  ".git-hooks",
  "githooks",
  "git-hooks",
  ".husky",
  ".lefthook",
  ".lefthook-local",
  ".cargo-husky",
  ".claude",
  ".claude-plugin",
  ".codex",
  ".codex-plugin",
  ".cursor",
  ".gemini",
  ".agents",
  ".agent",
  ".opencode",
  ".windsurf",
  ".cline",
  ".clinerules",
  ".roo",
  ".kilocode",
  ".kiro",
  ".continue",
  ".copilot",
  ".amazonq",
  ".aider",
  ".amp",
  ".factory",
  ".goose",
  ".junie",
  ".trae",
  ".augment",
  ".antigravity",
  ".vscode",
]);

const PROTECTED_FILENAMES = new Set([
  "codeowners",
  "action.yml",
  "action.yaml",
  ".gitmodules",
  ".mcp.json",
  "hooks.json",
  "opencode.json",
  "opencode.jsonc",
  ".overcommit.yml",
  ".overcommit.yaml",
  "rusty-hook.toml",
  ".rusty-hook.toml",
]);

const PROTECTED_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.?lefthook(?:-local)?\.(?:ya?ml|toml|jsonc?)$/,
  /^\.pre-commit-(?:config|hooks)\.ya?ml$/,
  /^\.huskyrc.*$/,
  /^\.?simple-git-hooks\.(?:json|[cm]?js|ya?ml)$/,
];

const SOURCE_HOOK_ANCESTORS = new Set(["src", "app"]);
// Folders whose hooks an agent, a package manager or CI may run.
const HOOK_RUNNER_DIR =
  /^\.|plugin|extension|claude|codex|cursor|gemini|opencode|^(?:scripts?|tools?|git|ci|bin)$/;
// Git runs a hook by its exact name (Git for Windows also `<name>.exe`), so only
// web source modules are exempt. `.mjs` and `.cjs` name scripts for Node itself.
const SOURCE_MODULE = /\.(?:[jt]sx?|vue|svelte)$/;
const GIT_HOOK_NAMES = new Set([
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
]);

function normalizedSegments(path: string): readonly string[] | undefined {
  if (
    path.length === 0 ||
    path.length > 512 ||
    !path.isWellFormed() ||
    /[\p{C}\uFFFD\\]/u.test(path)
  )
    return undefined;
  const parts = path.toLowerCase().split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".."))
    return undefined;
  return parts;
}

function matchesUnconditionalFixed(parts: readonly string[]): boolean {
  const root = parts[0] ?? "";
  const base = parts[parts.length - 1] ?? "";
  if (ROOT_PROTECTED_DIRS.has(root)) return true;
  if (parts.some((part) => PROTECTED_DIRS.has(part))) return true;
  if (PROTECTED_FILENAMES.has(base)) return true;
  return PROTECTED_FILENAME_PATTERNS.some((pattern) => pattern.test(base));
}

function isExemptSourceHook(parts: readonly string[]): boolean {
  const dirs = parts.slice(0, -1);
  const base = parts[parts.length - 1] ?? "";
  const firstHooks = dirs.indexOf("hooks");
  if (firstHooks < 0) return false;
  if (
    !SOURCE_MODULE.test(base) ||
    parts.some((part) => GIT_HOOK_NAMES.has(part.replace(/\..*$/, "")))
  )
    return false;
  if (dirs.some((dir) => HOOK_RUNNER_DIR.test(dir))) return false;
  return dirs
    .slice(0, firstHooks)
    .some((dir) => SOURCE_HOOK_ANCESTORS.has(dir));
}

/** Whether `path` lies in an ordinary `hooks/` folder below `src/` or `app/`
 * that is exempt from fixed protection once proven to be a regular file
 * without the executable bit. */
export function isSourceHookExemption(path: string): boolean {
  const parts = normalizedSegments(path);
  if (!parts || matchesUnconditionalFixed(parts)) return false;
  return isExemptSourceHook(parts);
}

/** Shared fixed protected-path check for both publishing and dashboard merges.
 * Matches case-insensitively and fails closed on malformed paths and non-regular
 * entries inside ordinary `src/` or `app/` hook folders. */
export function isFixedProtectedPath(path: string, regular = true): boolean {
  const parts = normalizedSegments(path);
  if (!parts) return true;
  if (matchesUnconditionalFixed(parts)) return true;
  if (!parts.includes("hooks")) return false;
  return !(regular && isExemptSourceHook(parts));
}

export function protectionRule(
  pattern: string,
  compile: (pattern: string) => ProtectedPathRule["matches"],
): ProtectedPathRule {
  const exclude = pattern.startsWith("!");
  return { exclude, matches: compile(protectionGlob(pattern)) };
}

export function protectionGlob(pattern: string): string {
  return pattern.startsWith("!") ? pattern.slice(1) : pattern;
}

export function canExceptPath(path: string): boolean {
  return (
    !/[^A-Za-z0-9._/-]/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

/** Fixed protections outrank exclusions. An exclusion requires regular-file evidence. */
export function isProtectedPath(
  path: string,
  fixed: boolean,
  regular: boolean,
  rules: readonly ProtectedPathRule[],
): boolean {
  if (fixed) return true;
  if (!rules.some((rule) => !rule.exclude && rule.matches(path))) return false;
  return (
    !regular ||
    !canExceptPath(path) ||
    !rules.some((rule) => rule.exclude && rule.matches(path))
  );
}
