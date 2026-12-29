// Scope: loaded into the installed Hub by the Team load tests, to inject one
// fault into the first host lease renewal after its deadline timer starts.
// `stall` stops the Hub process for the test to resume; `reset` also closes
// the renewal's connection once resumed, as after an idle keepalive close.
// With `JIG_TEST_HUB_FAULT_HOSTS` set to N, only the first renewal of the
// N-th host to renew is stalled: the last first answer the run waits for.
import { AsyncLocalStorage } from "node:async_hooks";
import { renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

type Listener = (request: IncomingMessage, response: ServerResponse) => void;

const fault = process.env.JIG_TEST_HUB_FAULT;
const pidFile = process.env.JIG_TEST_HUB_PID;
const nthHost = Number(process.env.JIG_TEST_HUB_FAULT_HOSTS ?? 1);

const isRenewal = (fault === "stall" || fault === "reset") && Boolean(pidFile);
const isSignup =
  fault === "expire-join" ||
  fault === "expire-redeem" ||
  fault === "refuse-join";
const path = fault === "expire-redeem" ? "/v1/join-redeem" : "/v1/join";
if (isRenewal || isSignup) {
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
      const target = isRenewal
        ? first && renewing.size === nthHost
        : !injected && request.url === path;
      return current.run(target ? request : undefined, () =>
        (handler as Listener)(request, response),
      );
    };
    return typeof options === "function"
      ? create.call(http, wrapped)
      : create.call(http, options, wrapped);
  }) as typeof http.createServer;

  let pending: [ReturnType<typeof setTimeout>, () => void] | undefined;
  if (fault === "expire-join" || fault === "expire-redeem") {
    const clear = globalThis.clearTimeout;
    globalThis.clearTimeout = ((t: ReturnType<typeof setTimeout>) => {
      if (pending && t === pending[0]) {
        const [, fn] = pending;
        pending = undefined;
        fn();
      }
      return clear(t);
    }) as typeof clearTimeout;
  } else if (fault === "refuse-join") {
    const parse = JSON.parse;
    JSON.parse = ((...a: Parameters<typeof JSON.parse>) => {
      const v = parse(...a);
      if (!injected && current.getStore() && v?.payload?.hostMode) {
        injected = true;
        v.payload.hostMode = "integration";
      }
      return v;
    }) as typeof JSON.parse;
  }
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof originalSetTimeout>) => {
    const timer = originalSetTimeout(...args);
    const request = current.getStore();
    if (injected || !request) return timer;
    if (isRenewal && args[1] === 2_000 && pidFile) {
      injected = true;
      writeFileSync(`${pidFile}.tmp`, String(process.pid));
      renameSync(`${pidFile}.tmp`, pidFile);
      process.kill(process.pid, "SIGSTOP");
      if (fault === "reset") request.socket.destroy();
    } else if (
      (fault === "expire-join" && args[1] === 2_000) ||
      (fault === "expire-redeem" && args[1] === 5_000)
    ) {
      injected = true;
      pending = [timer, args[0] as () => void];
    }
    return timer;
  }) as typeof setTimeout;
}
