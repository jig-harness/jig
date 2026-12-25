// Scope: loaded into the installed Hub by the Team load tests, to inject one
// fault into the first host lease renewal after its deadline timer starts.
// `stall` stops the Hub process for the test to resume; `reset` also closes
// the renewal's connection once resumed, as after an idle keepalive close.
// With `JIG_TEST_HUB_FAULT_HOSTS` set to N, only the first renewal of the
// N-th host to renew is stalled: the last first answer the run waits for.
import { AsyncLocalStorage } from "node:async_hooks";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

type Listener = (request: IncomingMessage, response: ServerResponse) => void;

const fault = process.env.JIG_TEST_HUB_FAULT;
const pidFile = process.env.JIG_TEST_HUB_PID;
const nthHost = Number(process.env.JIG_TEST_HUB_FAULT_HOSTS ?? 1);

if ((fault === "stall" || fault === "reset") && pidFile) {
  const http: typeof import("node:http") = createRequire(import.meta.url)(
    "node:http",
  );
  const create = http.createServer as (...args: unknown[]) => Server;
  const current = new AsyncLocalStorage<IncomingMessage | undefined>();
  let injected = false;
  const renewing = new Set<unknown>();

  http.createServer = ((options: unknown, listener?: Listener) => {
    const handler = typeof options === "function" ? options : listener;
    if (typeof handler !== "function")
      return create.call(http, options, listener);
    const wrapped: Listener = (request, response) => {
      const renewal =
        typeof request.url === "string" &&
        (request.url === "/v1/lease/renew" ||
          request.url.startsWith("/v1/lease/renew?"));
      const host = request.headers["x-jig-credential-id"];
      const first = renewal && !renewing.has(host);
      if (first) renewing.add(host);
      const target = first && renewing.size === nthHost;
      return current.run(target ? request : undefined, () =>
        (handler as Listener)(request, response),
      );
    };
    return typeof options === "function"
      ? create.call(http, wrapped)
      : create.call(http, options, wrapped);
  }) as typeof http.createServer;

  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof originalSetTimeout>) => {
    const timer = originalSetTimeout(...args);
    const request = current.getStore();
    if (!injected && request && args[1] === 2_000) {
      injected = true;
      writeFileSync(pidFile, String(process.pid));
      process.kill(process.pid, "SIGSTOP");
      if (fault === "reset") request.socket.destroy();
    }
    return timer;
  }) as typeof setTimeout;
}
