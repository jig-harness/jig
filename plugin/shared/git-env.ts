/** The environment a `git` call needs to answer for the repository at its working directory. */

/**
 * Every environment variable that overrides git's own `cwd`-based repository
 * discovery. Any of these exported into this process — a lefthook hook exports
 * `GIT_DIR` and `GIT_WORK_TREE` together, but nothing guarantees only that
 * shape reaches here — silently redirects a `cwd`-anchored `git` call at a
 * DIFFERENT repository than the caller is reasoning about.
 *
 * `GIT_DIR` alone, with no `GIT_WORK_TREE`, is the sharpest case: git then
 * treats the CURRENT DIRECTORY as the work tree while resolving refs from the
 * leaked dir, so `rev-parse --show-toplevel` reports `cwd` — matching whatever
 * anchor a caller checks it against — while `rev-parse HEAD` answers for
 * another repository entirely. `cwd` alone was never sufficient against any of
 * these. `GIT_NAMESPACE` is the same hazard through ref resolution
 * (`refs/namespaces/<ns>/…`) without touching which worktree is reported.
 *
 * ONE list and ONE scrubber, here, rather than a copy per entrypoint: a fix
 * that reaches one copy leaves every other copy open to the hazard it closed.
 * `proc.ts` and drive-pr's `lib/proc.ts` re-export them; the forge client's
 * governance, which `proc.ts` itself loads, imports them from here.
 */
export const GIT_LOCATION_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_NAMESPACE",
];

/**
 * Environment variables that move git's configuration sources, so a read
 * that assumes the defaults (user, system and repository files) can answer
 * for a different set than the process it is mirroring.
 */
const GIT_CONFIG_VARS = [
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_NOSYSTEM",
];

/**
 * `process.env` with every entry in `GIT_LOCATION_VARS` removed — pass as
 * `env:` to any `cwd`-anchored `git` call whose answer must be about the
 * repository at that `cwd`.
 *
 * Windows environment-variable names are case-INSENSITIVE, but a JS object's
 * property deletion is not: an inherited spelling like `Git_Dir` survives an
 * exact-match delete and is still read by git as `GIT_DIR`, reopening the leak
 * this exists to close. POSIX
 * names ARE case-sensitive, so the exact-match form stays correct and cheaper
 * there.
 */
export function gitIdentityEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env = { ...base };
  if (process.platform === "win32") {
    const targets = new Set(GIT_LOCATION_VARS.map((k) => k.toLowerCase()));
    for (const key of Object.keys(env)) {
      if (targets.has(key.toLowerCase())) delete env[key];
    }
  } else {
    for (const key of GIT_LOCATION_VARS) delete env[key];
  }
  return env;
}

/**
 * Whether `env` redirects git's repository or configuration discovery, so a
 * read anchored at a working directory may answer for something other than
 * the caller's current context. Such a caller is left to `git`/`gh` itself.
 */
export function gitConfigEnvOverride(
  env: Record<string, string | undefined>,
): boolean {
  const targets = new Set(
    [...GIT_LOCATION_VARS, ...GIT_CONFIG_VARS].map((k) => k.toLowerCase()),
  );
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    if (targets.has(key.toLowerCase())) return true;
  }
  return false;
}

/**
 * The `GIT_CONFIG_VARS` entries that can *add* configuration content — every
 * one except `GIT_CONFIG_NOSYSTEM`, which only removes the system file and so
 * cannot define an alias a `git` invocation would expand.
 */
const ALIAS_CAPABLE_CONFIG_VARS = [
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
];

/**
 * Whether `env` carries a git configuration override that can define an
 * `alias.*` the invocation itself expands: a configuration *source* moved or
 * replaced (`GIT_CONFIG`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`) or
 * configuration *content* supplied inline through the environment
 * (`GIT_CONFIG_COUNT` with its `GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*`
 * pairs, or git's internal `GIT_CONFIG_PARAMETERS`). POSIX environment
 * names are case-sensitive and these are exact git names, so the exact
 * spelling is the whole match.
 */
export function gitAliasCapableConfigEnv(
  env: Record<string, string | undefined>,
): boolean {
  for (const name of ALIAS_CAPABLE_CONFIG_VARS) {
    const value = env[name];
    if (value !== undefined && value !== "") return true;
  }
  return false;
}
