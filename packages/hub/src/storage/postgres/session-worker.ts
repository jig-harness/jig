// Scope: the worker thread that holds one PostgreSQL connection for a Hub that
// waits for each answer. It decides nothing: it sends what it is given.
import { type MessagePort, workerData } from "node:worker_threads";
import { PostgresFailure } from "./failure.ts";
import { type PostgresServer, serverOf } from "./server.ts";
import { heldValue, storedAnswer } from "./values.ts";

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

function failed(error: unknown): SessionReply {
  if (error instanceof PostgresFailure)
    return { code: error.code, message: error.message };
  const { errno, message } = error as { errno?: unknown; message?: unknown };
  // Only the server gives a five-character code. Class 08 and 57P end the
  // session, so what it was doing has no answer.
  const code =
    typeof errno === "string" && /^(?!08|57P)[0-9A-Z]{5}$/.test(errno)
      ? errno
      : "lost";
  return { code, message: String(message ?? error) };
}

/** Why there is no connection. A server that cannot be reached can come back.
 * One that has no TLS, or another certificate, is refused by its own code. */
function unconnected(error: unknown): SessionReply {
  const reply = failed(error);
  const { errno, code } = error as { errno?: unknown; code?: unknown };
  const isAway =
    typeof errno === "string" ||
    typeof code !== "string" ||
    /^(?:ERR_POSTGRES_CONNECTION_|E[A-Z]+$)/.test(code);
  return isAway || !("code" in reply) ? reply : { ...reply, code };
}

const connecting = serverOf(server).reserve();

port.on("message", async ({ text, params }: SessionRequest) => {
  let connection: Awaited<typeof connecting>;
  try {
    connection = await connecting;
  } catch (error) {
    return answer(unconnected(error));
  }
  try {
    const query = connection.unsafe(text, params.map(heldValue));
    const rows = await (params.length ? query : query.simple());
    answer({ rows: storedAnswer(rows, rows.columns ?? []) });
  } catch (error) {
    answer(failed(error));
  }
});
