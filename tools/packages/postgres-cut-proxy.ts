// Scope: a proxy in front of a PostgreSQL server that breaks one connection at
// a chosen statement. It runs in a thread of its own, because the program under
// test blocks its thread while it waits for an answer.
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";

/** What happens when a message with `at` in it arrives. */
export interface Break {
  readonly at: string;
  readonly how: /** The server never gets it, and nothing says so. */
    | "request-lost"
    /** The server does it, and its answer never arrives. */
    | "answer-lost"
    /** The connection closes before the server gets it. */
    | "closed-before"
    /** The connection closes when the server has answered. */
    | "closed-after";
  /** Deliver a withheld answer after this delay, if the client is still there. */
  readonly delayAnswerMs?: number;
  /** Whether later connections are refused as well. */
  readonly alone?: boolean;
  /** A second break, once this one has happened. */
  readonly and?: Break;
}

export async function cutProxy(target: URL) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { hostname: target.hostname, port: Number(target.port) },
  });
  const next = () =>
    new Promise<number>((resolve) => worker.once("message", resolve));
  const listening = next();
  const url = new URL(target);
  url.port = String(await listening);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= worker.terminate().then(() => undefined));
  return {
    url,
    close,
    /** Break the first connection that sends such a statement from now on. */
    async breakAt(plan: Break) {
      const ready = next();
      worker.postMessage(plan);
      await ready;
    },
    /** Whether every break of the last plan has happened. */
    async broken() {
      const answer = next();
      worker.postMessage("broken?");
      return (await answer) === 1;
    },
    [Symbol.asyncDispose]: close,
  };
}

function serve(server: { hostname: string; port: number }) {
  let plan: Break | undefined;
  let refusing = false;
  type State = "open" | "silent" | "deaf" | "closing";
  interface Pair {
    state: State;
    upstream?: Bun.Socket<undefined>;
    readonly early: Buffer[];
    delayAnswerMs: number | undefined;
  }
  const listener = Bun.listen<Pair>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      async open(client) {
        client.data = { state: "open", early: [], delayAnswerMs: undefined };
        if (refusing) return void client.end();
        const pair = client.data;
        pair.upstream = await Bun.connect({
          ...server,
          socket: {
            data(_socket, bytes) {
              if (pair.state === "closing") client.end();
              else if (pair.state === "open") client.write(bytes);
              else if (pair.delayAnswerMs !== undefined) {
                const answer = Buffer.from(bytes);
                setTimeout(() => {
                  if (pair.delayAnswerMs !== undefined) client.write(answer);
                }, pair.delayAnswerMs).unref();
              }
            },
            close: () => void client.end(),
          },
        });
        for (const bytes of pair.early.splice(0)) pair.upstream.write(bytes);
      },
      data(client, bytes) {
        const pair = client.data;
        if (pair.state !== "open") return;
        const found = plan && bytes.includes(plan.at) ? plan : undefined;
        if (found) {
          plan = found.and;
          refusing = found.alone ?? false;
          if (found.how === "request-lost") {
            pair.state = "deaf";
            return;
          }
          if (found.how === "closed-before") {
            pair.upstream?.end();
            return void client.end();
          }
          pair.state = found.how === "answer-lost" ? "silent" : "closing";
          pair.delayAnswerMs = found.delayAnswerMs;
        }
        if (pair.upstream) pair.upstream.write(bytes);
        else pair.early.push(Buffer.from(bytes));
      },
      // A silent network tells the server nothing about the client either.
      close: ({ data }) => {
        const delayed = data.delayAnswerMs !== undefined;
        data.delayAnswerMs = undefined;
        if (delayed || data.state === "open" || data.state === "closing")
          data.upstream?.end();
      },
    },
  });
  parentPort?.on("message", (next: Break | "broken?") => {
    if (next === "broken?") return parentPort?.postMessage(plan ? 0 : 1);
    plan = next;
    refusing = false;
    return parentPort?.postMessage(0);
  });
  parentPort?.postMessage(listener.port);
}

if (!isMainThread) serve(workerData);
