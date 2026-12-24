// Scope: the session that a Hub's decisions run on. After a lost answer it
// finds out what became of the transaction before anything else runs, and
// pauses for good when it can't (ADR-0016, 2026-12-23).
import { HubStorageError, type Queries, refuse } from "../connection.ts";
import { postgresStatement } from "./dialect.ts";
import { PostgresFailure, PostgresPaused } from "./failure.ts";
import type { PostgresServer } from "./server.ts";
import { ended, openSession, type PostgresSession } from "./session.ts";
import { type Standstill, standstill } from "./standstill.ts";

type Send = PostgresSession["send"];

/** Refuses a session whose database isn't the Hub's own. An address can lead to
 * another server tomorrow, so each new session is asked. */
export type Verify = (db: Queries) => void;

/** Open a session and run on it what each one here starts with. */
export function preparedSession(
  server: PostgresServer,
  waits: Standstill,
  setup: readonly string[],
  verify?: Verify,
): PostgresSession {
  const session = openSession(server, waits);
  try {
    for (const text of setup) session.send(text);
    verify?.(queriesOf(session.send));
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

/** One session after another. A lost one is replaced only once the server is
 * rid of it. When that can't be seen, everything here pauses for good. */
function keptSession(
  server: PostgresServer,
  waits: Standstill,
  initial: readonly string[],
  verify?: Verify,
) {
  const setup = [...initial];
  const open = () => preparedSession(server, waits, setup, verify);
  let session = waits.recover(open);
  let paused = false;

  function pause(): never {
    paused = true;
    throw new PostgresPaused();
  }

  function send(text: string, params?: readonly unknown[]) {
    if (paused) throw new PostgresPaused();
    return session.send(text, params);
  }

  /** Put a new session in the lost one's place. */
  function replace() {
    const { backend } = session;
    let next: PostgresSession | undefined;
    try {
      next = open();
      if (ended(next, backend)) {
        session = next;
        return;
      }
    } catch (error) {
      const isForeign = error instanceof HubStorageError;
      if (!isForeign && !(error instanceof PostgresFailure)) throw error;
    }
    next?.close();
    pause();
  }

  return {
    send,
    replace: () => waits.recover(replace),
    recover: waits.recover,
    pause,
    /** Run these now, and at the start of every session after this one. */
    prepare(statements: readonly string[]) {
      for (const text of statements) send(text);
      setup.push(...statements);
    },
    get lost() {
      return session.lost;
    },
    close: () => session.close(),
  };
}

type KeptSession = ReturnType<typeof keptSession>;

export const queriesOf = (send: Send): Queries => {
  const statement = (query: Parameters<Queries["all"]>[0]) => {
    if (typeof query === "string") return send(query);
    const { text, params } = postgresStatement(query.getSQL());
    return send(text, params);
  };
  return {
    all: statement,
    run: (query) => void statement(query),
  } as Queries;
};

/** Whether the server committed a transaction whose session is gone. Without
 * an answer to that, everything pauses. */
function committed(session: KeptSession, transaction: unknown): boolean {
  let status: unknown;
  try {
    status = session.send("SELECT pg_xact_status($1::text::xid8) AS status", [
      transaction,
    ])[0]?.status;
  } catch (error) {
    if (!(error instanceof PostgresFailure)) throw error;
  }
  if (status === "committed") return true;
  if (status === "aborted") return false;
  return session.pause();
}

/** Whether the new session's database holds what was committed. */
function confirmed(session: KeptSession, isStored: () => boolean): true {
  try {
    if (isStored()) return true;
  } catch (error) {
    if (!(error instanceof PostgresFailure)) throw error;
  }
  return session.pause();
}

/** Leave nothing of the open transaction, and be ready for the next one. A
 * session that did not confirm its rollback may still hold the transaction, so
 * it decides nothing more. */
function undo(session: KeptSession) {
  try {
    if (!session.lost) session.send("ROLLBACK");
  } catch (error) {
    if (!(error instanceof PostgresFailure)) throw error;
    session.close();
  }
  if (session.lost) session.replace();
}

export function decidingSession(
  server: PostgresServer,
  waits = standstill(server.timeoutMs),
  setup: readonly string[] = [],
  verify?: Verify,
) {
  const session = keptSession(server, waits, setup, verify);
  let isOpen = false;
  /** Why the open transaction lost its session. */
  let cause: unknown;

  function requireClosed() {
    // The inner `COMMIT` would store the first half of the outer decision.
    if (isOpen)
      throw new HubStorageError("storage-error", "a decision inside another");
  }

  /** Open a transaction, and take what it needs first. After an error it still
   * counts as open, until it is rolled back. */
  function begin(...first: readonly string[]) {
    requireClosed();
    cause = undefined;
    isOpen = true;
    session.send("BEGIN ISOLATION LEVEL READ COMMITTED");
    for (const text of first) session.send(text);
  }

  /** Leave nothing of the open transaction. */
  function rollback() {
    try {
      session.recover(() => undo(session));
    } finally {
      isOpen = false;
    }
  }

  /** Commit the open transaction. An error means that it left nothing. It is
   * still open when it could not even be asked for. After a lost answer
   * `isStored` tells whether this database has what was decided: a server that
   * took over can have given the transaction's number to another. */
  function commit(isStored = () => true) {
    // Once a statement failed, this one does too: PostgreSQL would answer a
    // `COMMIT` with a rollback and no error.
    const id = session.send("SELECT pg_current_xact_id()::text AS id")[0]?.id;
    try {
      session.send("COMMIT");
    } catch (error) {
      const landed = session.recover(() => {
        // The server refused it, or it was never sent.
        if (!session.lost) return undo(session);
        session.replace();
        return committed(session, id) && confirmed(session, isStored);
      });
      if (!landed) throw error;
    } finally {
      isOpen = false;
    }
  }

  /** One decision that `decide` makes without waiting for anything else. */
  function transaction<Result>(decide: (tx: Queries) => Result): Result {
    requireClosed();
    try {
      begin();
      const result = decide(db);
      commit();
      return result;
    } catch (error) {
      if (isOpen && !(error instanceof PostgresPaused)) rollback();
      isOpen = false;
      throw error;
    }
  }

  /** Inside the open transaction, or for a read outside one. */
  const db = queriesOf((text, params) => {
    try {
      return session.send(text, params);
    } catch (error) {
      // An open decision keeps its lost session until it is undone. On a new
      // one, the rest of it would be stored alone.
      if (session.lost && !isOpen && !(error instanceof PostgresPaused))
        session.replace();
      if (!session.lost || !isOpen) throw error;
      // A decision may go on after a part of it failed. What it asks next fails
      // for the same cause, and that one says whether to try again.
      cause ??= error;
      throw cause;
    }
  });

  return {
    db,
    begin,
    commit,
    rollback,
    transaction,
    get isOpen() {
      return isOpen;
    },
    prepare: session.prepare,
    close: session.close,
  };
}

/** Another session held what this one needed, and nothing was changed: a lock
 * that took too long, a deadlock, a conflict between two transactions. Or the
 * Hub had waited as long as it may, and undid what it had. */
const CONTENDED: readonly string[] = ["55P03", "40P01", "40001", "deadline"];

export function refusal(error: unknown) {
  if (error instanceof PostgresPaused) return refuse("recovery-paused");
  if (!(error instanceof PostgresFailure) || !CONTENDED.includes(error.code))
    return undefined;
  return { ok: false, code: "busy", postgresCode: error.code } as const;
}
