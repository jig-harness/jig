// Scope: one PostgreSQL session that the Hub waits on. The connection lives in
// a worker thread, so a decision never spans an `await` (ADR-0016, 2026-12-23).
// All waits of one turn share a deadline. A session that missed one is lost for good, and
// `ended` tells whether the server is rid of it.
import {
  MessageChannel,
  receiveMessageOnPort,
  Worker,
  type WorkerOptions,
} from "node:worker_threads";
import { PostgresFailure } from "./failure.ts";
import { LIBRARY } from "./functions.ts";
import type { PostgresServer } from "./server.ts";
import type {
  SessionReply,
  SessionRequest,
  SessionSetup,
} from "./session-worker.ts";
import type { Standstill } from "./standstill.ts";

export type Row = Record<string, unknown>;

/** The server's name for a session. A process ID alone can be used again. */
interface Backend {
  readonly pid: bigint;
  readonly started: string;
}

/** When a session started, in a form that no setting of the server changes. */
const STARTED = "extract(epoch FROM backend_start)::text";

export interface PostgresSession {
  readonly backend: Backend;
  readonly lost: boolean;
  send(text: string, params?: readonly unknown[]): Row[];
  close(): void;
}

/** The worker's program, which the build puts in here: an installed Hub is one
 * file. */
declare const __JIG_POSTGRES_SESSION__: string | undefined;

function startWorker(options: WorkerOptions): Worker {
  return typeof __JIG_POSTGRES_SESSION__ === "undefined"
    ? new Worker(new URL("./session-worker.ts", import.meta.url), options)
    : new Worker(__JIG_POSTGRES_SESSION__, { ...options, eval: true });
}

/** A session with the server's own limits, for the case that the Hub is gone:
 * it then ends an open transaction by itself. */
export function openSession(
  server: PostgresServer,
  waits: Standstill,
): PostgresSession {
  const { timeoutMs } = server;
  const { port1: port, port2 } = new MessageChannel();
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const setup: SessionSetup = { port: port2, flag, server };
  const worker = startWorker({ workerData: setup, transferList: [port2] });
  worker.unref();
  port.unref();
  let lost = false;

  function close() {
    lost = true;
    port.close();
    void worker.terminate();
  }

  function send(text: string, params: readonly unknown[] = []): Row[] {
    if (lost) throw new PostgresFailure("lost", "the session is closed");
    const left = waits.left();
    if (!left)
      throw new PostgresFailure(
        "deadline",
        "no time left to wait for the database",
      );
    const answered = Atomics.load(flag, 0);
    port.postMessage({ text, params } satisfies SessionRequest);
    waits.spend(() => Atomics.wait(flag, 0, answered, left));
    const reply = receiveMessageOnPort(port)?.message as
      | SessionReply
      | undefined;
    if (reply && "rows" in reply) return [...reply.rows];
    // Either way the session is gone. Only the first says that the server may
    // simply have been slow.
    if (!reply) {
      close();
      throw new PostgresFailure("deadline", `no answer within ${left} ms`);
    }
    if (reply.code === "lost") close();
    throw new PostgresFailure(reply.code, reply.message);
  }

  const settings: Readonly<Record<string, string>> = {
    // The server or the role may have another default. A decision that the Hub
    // answered for must be on disk.
    synchronous_commit: "on",
    // Shorter than the wait for a statement, or the session would be lost.
    lock_timeout: `${Math.max(1, Math.min(1_000, Math.floor(timeoutMs / 4)))}ms`,
    idle_in_transaction_session_timeout: `${2 * timeoutMs}ms`,
    client_connection_check_interval: "1s",
    // A Hub whose machine is gone sends no goodbye, and its transaction holds
    // the lock that the next Hub needs.
    tcp_keepalives_idle: "10",
    tcp_keepalives_interval: "5",
    tcp_keepalives_count: "3",
    // The Hub's statements are short: compiling one costs more than it saves.
    jit: "off",
    // Planning anew for each set of parameters costs more than it saves too.
    plan_cache_mode: "force_generic_plan",
  };
  let backend: Row | undefined;
  try {
    for (const [name, value] of Object.entries(settings))
      send(`SET ${name} = '${value}'`);
    send(
      "SELECT set_config('search_path',concat_ws(',',current_setting('search_path'),$1::text),false)",
      [LIBRARY],
    );
    [backend] = send(
      `SELECT pid, ${STARTED} AS started FROM pg_stat_activity WHERE pid=pg_backend_pid()`,
    );
  } catch (error) {
    close();
    throw error;
  }
  return {
    backend: backend as unknown as Backend,
    get lost() {
      return lost;
    },
    send,
    close,
  };
}

/** End a lost session from another one, and see that it is gone. Until then it
 * may still hold its locks, and a `COMMIT` it was sent may still land. */
export function ended(by: PostgresSession, { pid, started }: Backend): boolean {
  const own = `pid=$1::bigint AND ${STARTED}=$2`;
  by.send(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE ${own}`,
    [pid, started],
  );
  for (let turn = 0; turn < 50; turn++) {
    const [left] = by.send(`SELECT 1 FROM pg_stat_activity WHERE ${own}`, [
      pid,
      started,
    ]);
    if (!left) return true;
    by.send("SELECT pg_sleep(0.02)");
  }
  return false;
}
