// Scope: what the drill builds into the Hub in place of the PostgreSQL recovery
// log when no server is at hand: the SQLite recovery log of the other recovery
// tests, in the program's own directory. The rest of the program is unchanged.
import type {
  HostedRecoveryLog,
  RecoveryCoordinatorPort,
} from "../../../packages/hub/src/recovery-log/port.ts";
import { openLocalRecoveryAnchor } from "../recovery-log/local-anchor.ts";

export { parseRecoveryConnection } from "../../../packages/hub/src/recovery-log/postgres.ts";

/** The log's file, beside the installed program that uses it. */
export const LOCAL_LOG = "recovery-log.sqlite";

function open() {
  const { [Symbol.dispose]: dispose, ...log } =
    openLocalRecoveryAnchor(LOCAL_LOG);
  return { ...log, close: async () => dispose() };
}

export const openPostgresRecoveryLog = (): HostedRecoveryLog & {
  close(): Promise<void>;
} => open();

export const openPostgresRecoveryCoordinator = (): RecoveryCoordinatorPort & {
  close(): Promise<void>;
} => open();
