/** The budget database's migrations, shared by admission and the cost ledger. */
import type { Migration } from "../records/db.ts";
export const BUDGET_MIGRATIONS: readonly Migration[] = [
  {
    additive: false,
    sql: "CREATE TABLE tracker_budget (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  },
  {
    additive: true,
    sql: `CREATE TABLE outbound_cost (
      hour INTEGER NOT NULL, system TEXT NOT NULL, credential TEXT NOT NULL,
      operation TEXT NOT NULL, caller TEXT NOT NULL, unit TEXT NOT NULL,
      requests INTEGER NOT NULL, cost REAL NOT NULL, unknown_cost INTEGER NOT NULL,
      estimated INTEGER NOT NULL, duration_ms REAL NOT NULL, failures TEXT NOT NULL,
      PRIMARY KEY (hour, system, credential, operation, caller, unit)
    );`,
  },
  {
    additive: true,
    sql: "CREATE TABLE forge_pacing (owner TEXT PRIMARY KEY, next_at REAL NOT NULL);",
  },
  {
    // A GitHub credential's quota owner, found once and shared by every
    // process (`github-owner.ts`): the owner's record key, whether it was
    // verified, the login it answered with, and when to look again.
    additive: true,
    sql: `CREATE TABLE github_owner (
      credential TEXT NOT NULL, host TEXT NOT NULL, owner TEXT NOT NULL,
      verified INTEGER NOT NULL, login TEXT, checked_at INTEGER NOT NULL,
      retry_at INTEGER NOT NULL, PRIMARY KEY (credential, host)
    );`,
  },
  {
    // Which quota owner and which of its windows an hourly ledger row spent,
    // beside the row (`ledger.ts`): a table of its own, so a copy that writes
    // the row's twelve columns by position still writes it.
    additive: true,
    sql: `CREATE TABLE outbound_cost_quota (
      hour INTEGER NOT NULL, system TEXT NOT NULL, credential TEXT NOT NULL,
      operation TEXT NOT NULL, caller TEXT NOT NULL, unit TEXT NOT NULL,
      owner TEXT, quota_window TEXT,
      PRIMARY KEY (hour, system, credential, operation, caller, unit)
    );`,
  },
  {
    // How many of an hourly ledger row's requests a conditional request
    // answered `304 Not Modified` (`ledger.ts`), beside the row for the same
    // reason as the quota table: a copy that writes the row's columns by
    // position still writes it.
    additive: true,
    sql: `CREATE TABLE outbound_cost_not_modified (
      hour INTEGER NOT NULL, system TEXT NOT NULL, credential TEXT NOT NULL,
      operation TEXT NOT NULL, caller TEXT NOT NULL, unit TEXT NOT NULL,
      not_modified INTEGER NOT NULL,
      PRIMARY KEY (hour, system, credential, operation, caller, unit)
    );`,
  },
  {
    // The part of an hourly ledger row's spending each repository took
    // (`ledger.ts`), beside the row for the same reason as the quota table:
    // a copy that writes the row's columns by position still writes it.
    // What the row holds beyond its repositories' parts is its spending on
    // no known repository.
    additive: true,
    sql: `CREATE TABLE outbound_cost_repository (
      hour INTEGER NOT NULL, system TEXT NOT NULL, credential TEXT NOT NULL,
      operation TEXT NOT NULL, caller TEXT NOT NULL, unit TEXT NOT NULL,
      repository TEXT NOT NULL, requests INTEGER NOT NULL, cost REAL NOT NULL,
      unknown_cost INTEGER NOT NULL, not_modified INTEGER NOT NULL,
      PRIMARY KEY (hour, system, credential, operation, caller, unit, repository)
    );`,
  },
  {
    // Each launch on a provider account (`provider-budget.ts`): what it
    // reserved against its account's daily cap and what it cost, on the
    // account's date in the cap's time zone, with its stage, item,
    // repository, model and tokens.
    additive: true,
    sql: `CREATE TABLE provider_pass (
      launch TEXT PRIMARY KEY, account TEXT NOT NULL, provider TEXT NOT NULL,
      stage TEXT NOT NULL, item TEXT, repository TEXT, model TEXT,
      day TEXT NOT NULL, reserved INTEGER NOT NULL, cost INTEGER,
      source TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
      started_at INTEGER NOT NULL, ended_at INTEGER
    );`,
  },
  {
    // The access patterns of admission and the account report: an account's
    // passes by day, and by end time for the mean cost.
    additive: true,
    sql: "CREATE INDEX provider_pass_account_day ON provider_pass (account, day);",
  },
  {
    additive: true,
    sql: "CREATE INDEX provider_pass_account_end ON provider_pass (account, ended_at);",
  },
  {
    // The idempotency keys of records written once (`ledger.ts`): a provider
    // pass's launch, so settling it again adds nothing to its hour.
    additive: true,
    sql: "CREATE TABLE outbound_cost_once (key TEXT PRIMARY KEY, at INTEGER NOT NULL);",
  },
  {
    // Which hourly aggregate row and repository each idempotent ledger record
    // counted in (`ledger.ts`), beside `outbound_cost_once` so a copy that
    // writes that table's two columns by position still writes it.
    additive: true,
    sql: `CREATE TABLE outbound_cost_once_row (
      key TEXT PRIMARY KEY REFERENCES outbound_cost_once(key) ON DELETE CASCADE,
      hour INTEGER NOT NULL, system TEXT NOT NULL,
      credential TEXT NOT NULL, operation TEXT NOT NULL, caller TEXT NOT NULL,
      unit TEXT NOT NULL, repository TEXT NOT NULL
    );`,
  },
  {
    // An account's open reservations, which count on every day until they
    // settle (`provider-budget.ts`), found without reading its settled rows.
    additive: true,
    sql: "CREATE INDEX provider_pass_account_open ON provider_pass (account) WHERE source = 'reserved';",
  },
];
