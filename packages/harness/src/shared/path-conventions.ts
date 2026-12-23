/**
 * Shared ecosystem lockfile and vendored-directory conventions, independent of
 * any regeneration-command registry (`shared/conflicts/lockfiles.ts`).
 */

/** Lockfiles, by the ecosystem whose package manager writes them. */
export const LOCKFILE_GROUPS: readonly [string, readonly string[]][] = [
  [
    "JavaScript",
    [
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "deno.lock",
    ],
  ],
  ["Python", ["poetry.lock", "uv.lock", "Pipfile.lock", "pdm.lock"]],
  ["Go", ["go.sum"]],
  ["Rust", ["Cargo.lock"]],
  ["Ruby", ["Gemfile.lock"]],
  ["PHP", ["composer.lock"]],
  ["Java/Kotlin", ["gradle.lockfile"]],
  [".NET", ["packages.lock.json"]],
  ["Elixir", ["mix.lock"]],
  ["Swift", ["Package.resolved"]],
  ["Dart", ["pubspec.lock"]],
  ["Nix", ["flake.lock"]],
];

/** Every lockfile basename across the ecosystems above. */
export const LOCKFILE_NAMES: readonly string[] = LOCKFILE_GROUPS.flatMap(
  ([, names]) => names,
);

/** Vendored directory segments: another project's code kept in this one. */
export const VENDORED_DIR_NAMES: readonly string[] = [
  "vendor",
  "third_party",
  "third-party",
  "node_modules",
];
