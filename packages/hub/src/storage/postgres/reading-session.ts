// Scope: the sessions that only read. A lost one held nothing that anybody
// waits for, so the next read opens another. After an attempt that failed,
// reads are refused for a while: each would keep the whole Hub waiting.
import { PostgresFailure } from "./failure.ts";
import { preparedSession } from "./deciding-session.ts";
import type { PostgresServer } from "./server.ts";
import type { PostgresSession } from "./session.ts";
import type { Standstill } from "./standstill.ts";

const READ_ONLY = "SET default_transaction_read_only='on'";
/** What a held transaction reads is of one moment. */
export const ONE_MOMENT = "SET default_transaction_isolation='repeatable read'";

export function readingSessions(server: PostgresServer, waits: Standstill) {
  let refusedUntil = 0;
  function open(setup: readonly string[] = []): PostgresSession {
    if (performance.now() < refusedUntil)
      throw new PostgresFailure("lost", "the database gave no answer just now");
    try {
      return waits.recover(() =>
        preparedSession(server, waits, [READ_ONLY, ...setup]),
      );
    } catch (error) {
      refusedUntil = performance.now() + server.timeoutMs;
      throw error;
    }
  }

  return {
    open,
    /** One session after another, for reads that stand alone. */
    kept() {
      let session: PostgresSession | undefined;
      let isClosed = false;
      return {
        send(text: string, params?: readonly unknown[]) {
          if (isClosed)
            throw new PostgresFailure("lost", "the store is closed");
          if (!session || session.lost) session = open();
          return session.send(text, params);
        },
        close() {
          isClosed = true;
          session?.close();
        },
      };
    },
  };
}
