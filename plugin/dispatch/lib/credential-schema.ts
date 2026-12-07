/** Durable state for credential checks and host account requests. */
export const CREDENTIAL_STATE_SQL = `
  CREATE TABLE account_credentials (
    vendor TEXT NOT NULL,
    config_dir TEXT NOT NULL,
    reason TEXT,
    since_ms INTEGER,
    failures INTEGER NOT NULL DEFAULT 0,
    visible INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0,
    wall_until INTEGER NOT NULL DEFAULT 0,
    lease TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    request TEXT CHECK (request IN ('retest', 'clear')),
    revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (vendor, config_dir)
  );`;
