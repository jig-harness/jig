// Scope: how the Hub reaches its PostgreSQL server, for the worker thread that
// decisions wait on and for the longer work before a Hub starts.
import type { SQL } from "bun";
import { parseRecoveryConnection } from "../../recovery-log/postgres.ts";

export interface PostgresServer {
  readonly url: string;
  /** The certificate authority of a server that isn't on this machine. */
  readonly ca?: string | undefined;
  /** How long the Hub may stand still for the database: all waits between two
   * turns of its event loop together, and at most a minute. */
  readonly timeoutMs: number;
}

/** One connection, under the transport rules of the recovery log. */
export function serverOf({ url, ca, timeoutMs }: PostgresServer): SQL {
  const { parsed, verifyServer, username, password, database } =
    parseRecoveryConnection(url, ca === undefined ? {} : { ca });
  return new Bun.SQL(parsed, {
    username,
    password: () => password,
    database,
    max: 1,
    idleTimeout: 0,
    maxLifetime: 0,
    connectionTimeout: Math.max(1, Math.ceil(timeoutMs / 1_000)),
    bigint: true,
    tls: verifyServer ? { rejectUnauthorized: true, ca } : false,
  });
}
