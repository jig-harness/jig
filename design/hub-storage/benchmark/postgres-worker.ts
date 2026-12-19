// Worker thread of the PostgreSQL test adapter: owns one connection and
// answers each statement posted by postgres.ts.
import { SQL } from "bun";
import { type parentPort, workerData } from "node:worker_threads";

interface Request {
  readonly text: string;
  readonly params: unknown[];
}

const { url, port, signal } = workerData as {
  url: string;
  port: NonNullable<typeof parentPort>;
  signal: SharedArrayBuffer;
};
const flag = new Int32Array(signal);
const connection = new SQL({ url, max: 1, bigint: true, idleTimeout: 0 });

port.on("message", async ({ text, params }: Request) => {
  let reply: unknown;
  try {
    const rows = params.length
      ? await connection.unsafe(text, params)
      : await connection.unsafe(text).simple();
    reply = { rows: [...rows].map((row: object) => ({ ...row })) };
  } catch (error) {
    const failure = error as { message: string; errno?: string; code?: string };
    reply = {
      error: { message: failure.message, code: failure.errno ?? failure.code },
    };
  }
  port.postMessage(reply);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
