// Scope: one PostgreSQL session that the Hub waits on. The connection lives in
// a worker thread, so a decision never spans an `await` (ADR-0016, 2026-12-23).
// Every wait has a deadline. A session that missed one is lost for good, and
// `ended` tells whether the server is rid of it.
import {
  MessageChannel,
  receiveMessageOnPort,
  Worker,
} from "node:worker_threads";
import { PostgresFailure } from "./failure.ts";
import type { PostgresServer } from "./server.ts";
import type {
  SessionReply,
  SessionRequest,
  SessionSetup,
} from "./session-worker.ts";

export type Row = Record<string, unknown>;

/** The server's name for a session. A process ID alone can be used again. */
interface Backend {
  readonly pid: bigint;
  readonly started: string;
}

export interface PostgresSession {
  readonly backend: Backend;
  readonly lost: boolean;
  send(text: string, params?: readonly unknown[]): Row[];
  close(): void;
}

/** A session with the server's own limits, for the case that the Hub is gone:
 * it then ends an open transaction by itself. */
export function openSession(server: PostgresServer): PostgresSession {
  const { timeoutMs } = server;
  const { port1: port, port2 } = new MessageChannel();
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const setup: SessionSetup = { port: port2, flag, server };
  const worker = new Worker(new URL("./session-worker.ts", import.meta.url), {
    workerData: setup,
    transferList: [port2],
  });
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
    const answered = Atomics.load(flag, 0);
    port.postMessage({ text, params } satisfies SessionRequest);
    Atomics.wait(flag, 0, answered, timeoutMs);
    const reply = receiveMessageOnPort(port)?.message as
      | SessionReply
      | undefined;
    if (reply && "rows" in reply) return [...reply.rows];
    const { code, message } = reply ?? {
      code: "lost",
      message: `no answer within ${timeoutMs} ms`,
    };
    if (code === "lost") close();
    throw new PostgresFailure(code, message);
  }

  const milliseconds = (value: number) => `'${value}ms'`;
  send(`SET lock_timeout = ${milliseconds(Math.min(1_000, timeoutMs / 2))}`);
  send(
    `SET idle_in_transaction_session_timeout = ${milliseconds(2 * timeoutMs)}`,
  );
  send("SET client_connection_check_interval = '1s'");
  const [backend] = send(
    "SELECT pid, backend_start::text AS started FROM pg_stat_activity WHERE pid=pg_backend_pid()",
  );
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
  const own = "pid=$1::bigint AND backend_start::text=$2";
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
