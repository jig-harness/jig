/**
 * The schema of the dispatcher's per-pass usage table (`pass-usage.ts`),
 * apart from its writer so the state database's migrations (`state.ts`)
 * import it without importing the writer, which imports them.
 */

/** The table, created by the state database's migration. */
export const PASS_USAGE_SQL = `CREATE TABLE pass_usage (
  launch TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  stage TEXT NOT NULL,
  account TEXT NOT NULL,
  account_kind TEXT NOT NULL,
  harness TEXT NOT NULL,
  model TEXT,
  usage TEXT NOT NULL,
  input_tokens INTEGER,
  cache_write_tokens INTEGER,
  cache_read_tokens INTEGER,
  output_tokens INTEGER,
  subagent_tokens INTEGER,
  subagent_roles TEXT,
  billing TEXT NOT NULL,
  cost_micros INTEGER,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  exit_code INTEGER,
  recorded_at TEXT NOT NULL
);`;

/** Additive migration adding skill variant, route and delegation columns to `pass_usage`. */
export const PASS_USAGE_TELEMETRY_MIGRATION = {
  additive: true,
  sql: `ALTER TABLE pass_usage ADD COLUMN release TEXT;
ALTER TABLE pass_usage ADD COLUMN skill_variant TEXT;
ALTER TABLE pass_usage ADD COLUMN route_agent TEXT;
ALTER TABLE pass_usage ADD COLUMN route_tier TEXT;
ALTER TABLE pass_usage ADD COLUMN route_model TEXT;
ALTER TABLE pass_usage ADD COLUMN route_effort TEXT;
ALTER TABLE pass_usage ADD COLUMN delegation TEXT;
ALTER TABLE pass_usage ADD COLUMN delegated_role TEXT;`,
} as const;

/** The columns the wrapper writes, in schema order. */
export const PASS_USAGE_COLUMNS = [
  "launch",
  "repo",
  "stage",
  "account",
  "account_kind",
  "harness",
  "model",
  "usage",
  "input_tokens",
  "cache_write_tokens",
  "cache_read_tokens",
  "output_tokens",
  "subagent_tokens",
  "subagent_roles",
  "billing",
  "cost_micros",
  "duration_ms",
  "outcome",
  "exit_code",
  "recorded_at",
  "release",
  "skill_variant",
  "route_agent",
  "route_tier",
  "route_model",
  "route_effort",
  "delegation",
  "delegated_role",
] as const;
