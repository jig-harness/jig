// Scope: loaded into the installed Hub by the Team load tests, to inject one
// fault into the first host lease renewal after its deadline timer starts, or
// to expire the first `/v1/join` (after its body arrives) and `/v1/join-redeem`
// (after its durable commits finish, right before `withinRequestDeadline` checks
// the deadline and replies).
// `stall` stops the Hub process for the test to resume; `reset` also closes
// the renewal's connection once resumed, as after an idle keepalive close.
// With `JIG_TEST_HUB_FAULT_HOSTS` set to N, only the first renewal of the
// N-th host to renew is stalled: the last first answer the run waits for.
import { AsyncLocalStorage } from "node:async_hooks";
import { renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createRequire } from "node:module";

type Listener = (request: IncomingMessage, response: ServerResponse) => void;
type TimeoutArgs = Parameters<typeof globalThis.setTimeout>;
type Timer = ReturnType<typeof globalThis.setTimeout>;

const fault = process.env.JIG_TEST_HUB_FAULT;
const pidFile = process.env.JIG_TEST_HUB_PID;
const nthHost = Number(process.env.JIG_TEST_HUB_FAULT_HOSTS ?? 1);

function interceptRequests(
  track: (request: IncomingMessage) => IncomingMessage | undefined,
  onTimeout: (
    request: IncomingMessage,
    args: TimeoutArgs,
    timer: Timer,
  ) => void,
) {
  const http: typeof import("node:http") = createRequire(import.meta.url)(
    "node:http",
  );
  const create = http.createServer as (...args: unknown[]) => Server;
  const current = new AsyncLocalStorage<IncomingMessage | undefined>();

  http.createServer = ((options: unknown, listener?: Listener) => {
    const handler = typeof options === "function" ? options : listener;
    if (typeof handler !== "function")
      return create.call(http, options, listener);
    const wrapped: Listener = (request, response) =>
      current.run(track(request), () =>
        (handler as Listener)(request, response),
      );
    return typeof options === "function"
      ? create.call(http, wrapped)
      : create.call(http, options, wrapped);
  }) as typeof http.createServer;

  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: TimeoutArgs) => {
    const timer = originalSetTimeout(...args);
    const request = current.getStore();
    if (request) onTimeout(request, args, timer);
    return timer;
  }) as typeof setTimeout;
}

if ((fault === "stall" || fault === "reset") && pidFile) {
  let injected = false;
  const renewing = new Set<unknown>();
  interceptRequests(
    (request) => {
      const renewal =
        typeof request.url === "string" &&
        (request.url === "/v1/lease/renew" ||
          request.url.startsWith("/v1/lease/renew?"));
      const host = request.headers["x-jig-credential-id"];
      const first = renewal && !renewing.has(host);
      if (first) renewing.add(host);
      return first && renewing.size === nthHost ? request : undefined;
    },
    (request, args) => {
      if (injected || args[1] !== 2_000) return;
      injected = true;
      const tmp = `${pidFile}.tmp`;
      writeFileSync(tmp, String(process.pid));
      renameSync(tmp, pidFile);
      process.kill(process.pid, "SIGSTOP");
      if (fault === "reset") request.socket.destroy();
    },
  );
} else if (fault === "expire-signup") {
  const joinExpirers = new WeakMap<IncomingMessage, () => void>();
  const redeemExpirers = new Map<Timer, () => void>();
  const targets = new Set(["/v1/join", "/v1/join-redeem"]);

  // `withinRequestDeadline` calls `clearTimeout(timer)` in `work.then(...)`
  // right after the handler's durable commits finish and right before `check()`.
  // Expiring there delivers `deadline-passed` after `redeemJoin` committed.
  const originalClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = ((timer: Timer) => {
    const expire = redeemExpirers.get(timer);
    if (expire) {
      redeemExpirers.delete(timer);
      expire();
    }
    return originalClearTimeout(timer);
  }) as typeof clearTimeout;

  interceptRequests(
    (request) => {
      const path = typeof request.url === "string" ? request.url : "";
      if (!targets.has(path)) return undefined;
      targets.delete(path);
      if (path === "/v1/join") {
        request.once("end", () => {
          setImmediate(() => {
            joinExpirers.get(request)?.();
          });
        });
      }
      return request;
    },
    (request, args, timer) => {
      if (typeof args[0] !== "function") return;
      if (request.url === "/v1/join" && args[1] === 2_000) {
        if (!joinExpirers.has(request))
          joinExpirers.set(request, args[0] as () => void);
      } else if (request.url === "/v1/join-redeem" && args[1] === 5_000) {
        redeemExpirers.set(timer, args[0] as () => void);
      }
    },
  );
}
