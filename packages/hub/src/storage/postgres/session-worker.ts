// Scope: the worker thread that holds one PostgreSQL connection for a Hub that
// waits for each answer. It decides nothing: it sends what it is given.
import { type MessagePort, workerData } from "node:worker_threads";
import { type PostgresServer, serverOf } from "./server.ts";

export interface SessionRequest {
  readonly text: string;
  readonly params: readonly unknown[];
}
export type SessionReply =
  | { readonly rows: readonly Record<string, unknown>[] }
  | { readonly code: string; readonly message: string };
export interface SessionSetup {
  readonly port: MessagePort;
  readonly flag: Int32Array;
  readonly server: PostgresServer;
}

const { port, flag, server } = workerData as SessionSetup;

function answer(reply: SessionReply) {
  port.postMessage(reply);
  Atomics.add(flag, 0, 1);
  Atomics.notify(flag, 0);
}

/** Every whole number is a bigint, as the Hub's SQLite connection gives it. */
const stored = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) ? BigInt(value) : value;

function failed(error: unknown): SessionReply {
  const { errno, message } = error as { errno?: unknown; message?: unknown };
  // Only the server gives a five-character code. Class 08 and 57P end the
  // session, so what it was doing has no answer.
  const code =
    typeof errno === "string" && /^(?!08|57P)[0-9A-Z]{5}$/.test(errno)
      ? errno
      : "lost";
  return { code, message: String(message ?? error) };
}

const connecting = serverOf(server).reserve();

port.on("message", async ({ text, params }: SessionRequest) => {
  try {
    const connection = await connecting;
    const query = connection.unsafe(text, [...params]);
    const rows: Record<string, unknown>[] = await (params.length
      ? query
      : query.simple());
    answer({
      rows: rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [name, stored(value)]),
        ),
      ),
    });
  } catch (error) {
    answer(failed(error));
  }
});
