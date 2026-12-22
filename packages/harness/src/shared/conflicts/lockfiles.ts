/**
 * Lockfile name → the command that rebuilds it from its manifest. Kept to the
 * common package managers; a repository adds or replaces entries through
 * `resolve_conflicts.generated`.
 */
export const LOCKFILES: Readonly<Record<string, string>> = {
  "bun.lock": "bun install",
  "bun.lockb": "bun install",
  "package-lock.json": "npm install --package-lock-only",
  "npm-shrinkwrap.json": "npm install --package-lock-only",
  "pnpm-lock.yaml": "pnpm install --lockfile-only",
  "yarn.lock": "yarn install",
  "Cargo.lock": "cargo update --workspace",
  "go.sum": "go mod tidy",
  "uv.lock": "uv lock",
  "poetry.lock": "poetry lock",
  "Gemfile.lock": "bundle lock",
  "composer.lock": "composer update --lock",
};
