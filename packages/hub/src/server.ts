import { observeLoopPass } from "./adapters/loop-stalls.ts";
import { chmodSync } from "node:fs";
import { createServer } from "node:http";
import type { Server as NetServer } from "node:net";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { reportDefect } from "./server/defect.ts";
import { type DispatchContext, dispatch } from "./server/dispatch.ts";
import { quarantineSource } from "./server/quarantine.ts";
import { takeOver } from "./server/takeover.ts";
import { bindUnixSocket } from "./server/unix-socket.ts";
import {
  RELAY_BUILD_HEADER,
  relayFrame,
  servedRelayBuild,
} from "./server/relay.ts";
import { createChallengeQuota, createLanes } from "./server/lanes.ts";
import { type Failure, failed, type Outcome } from "./server/outcome.ts";
import {
  requestFailure,
  RequestRefusal,
  type WebhookCheck,
} from "./server/refusal.ts";
import {
  frameRefusal,
  guardHostFrame,
  frameReply,
  type ReplyCorrelation,
  type ReplyFrame,
  replyTraceId,
  reportWebhookRefusal,
} from "./server/reply.ts";
import {
  createHubReplySigner,
  hostSignatureNonce,
} from "./server/signatures.ts";
import {
  checkStartup,
  HubStartupError,
  isNonNegativeInteger,
} from "./server/startup.ts";
import type {
  HubAddress,
  HubHandlers,
  HubListener,
  HubOptions,
  HubReply,
  HubStartupFailureCode,
  HubStartupOutcome,
  HubStopOutcome,
  RunningHub,
} from "./server/types.ts";
import { readHeaders } from "./server/wire.ts";

export type { Failure, Outcome } from "./server/outcome.ts";
export type {
  IntegrationIdentity,
  IntegrationIntakeGrant,
  IntegrationSourceBinding,
} from "./server/connector-grant.ts";
export {
  createSourceIntakeHandlers,
  type SourceIntakeOptions,
} from "./server/intake.ts";
export {
  createInventoryIntakeHandlers,
  type InventoryIntakeOptions,
} from "./server/inventory-intake.ts";
export { HUB_SCHEMA_VERSION } from "./storage/version.ts";
export type {
  HostCredential,
  HostNonce,
  HubAddress,
  HubAuth,
  HubAuthMode,
  HubDefect,
  HubHandler,
  HubHandlers,
  HubLanes,
  HubListener,
  HubOptions,
  HubPrincipal,
  HubRateLimitRequest,
  HubReply,
  HubRequest,
  HubRequestDeadline,
  HubStartupEvidence,
  HubStartupFailureCode,
  HubStartupOutcome,
  HubStopOutcome,
  RunningHub,
  ViewerPrincipal,
  WebhookSource,
} from "./server/types.ts";

function writeFrame(
  response: ServerResponse,
  frame: ReplyFrame,
  close: boolean,
): void {
  if (response.destroyed) return;
  const headers: Record<string, string | string[]> = Object.fromEntries(
    frame.headers,
  );
  const cookies = frame.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  if (close) headers.Connection = "close";
  response.writeHead(frame.status, headers);
  response.end(frame.bytes);
}

function writeRawFrame(socket: Duplex, frame: ReplyFrame): void {
  if (socket.destroyed || !socket.writable) return;
  const headers = [
    `HTTP/1.1 ${frame.status} Request Refused`,
    "Connection: close",
    ...Array.from(frame.headers, ([name, value]) => `${name}: ${value}`),
    "",
    "",
  ].join("\r\n");
  socket.end(Buffer.concat([Buffer.from(headers), frame.bytes]));
}

function watchWebhookReply(
  context: DispatchContext,
  response: ServerResponse,
  correlation: ReplyCorrelation,
): void {
  const closed = () => {
    if (!response.writableFinished) {
      reportWebhookRefusal(context, correlation, {
        ...requestFailure("invalid-request"),
        check: "sender-left",
      });
    }
  };
  if (response.destroyed) closed();
  else response.once("close", closed);
}

/** Transport errors: the peer went away, it sent nothing the parser refused. */
const BROKEN_OFF = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

const brokenOff = (error: Error) =>
  BROKEN_OFF.has((error as NodeJS.ErrnoException).code ?? "");

async function refusedProtocol(
  context: DispatchContext,
  listener: HubListener,
  request?: IncomingMessage,
  check: WebhookCheck = "http",
): Promise<ReplyFrame> {
  const correlation: ReplyCorrelation = {};
  if (request?.method) correlation.method = request.method;
  if (request && listener === "host") {
    try {
      const nonce = hostSignatureNonce(readHeaders(request));
      if (nonce !== undefined) correlation.nonce = nonce;
    } catch (error) {
      if (!(error instanceof RequestRefusal)) {
        return guardHostFrame(context, listener, correlation, (sign) =>
          frameRefusal(
            context,
            listener,
            correlation,
            requestFailure("internal-defect", undefined, error),
            sign,
          ),
        );
      }
    }
  }
  return guardHostFrame(context, listener, correlation, (sign) =>
    frameRefusal(
      context,
      listener,
      correlation,
      { ...requestFailure("invalid-request"), check },
      sign,
    ),
  );
}

function withRelayBuild(
  relayBuild: string | undefined,
  reply: HubReply,
  frame: ReplyFrame,
): ReplyFrame {
  if (
    !relayBuild ||
    reply.status !== 200 ||
    typeof reply.message !== "object" ||
    reply.message === null ||
    !("kind" in reply.message) ||
    reply.message.kind !== "viewer.hello"
  ) {
    return frame;
  }
  const headers = new Headers(frame.headers);
  headers.set(RELAY_BUILD_HEADER, relayBuild);
  return { ...frame, headers };
}

async function requestFrame(
  context: DispatchContext,
  listener: HubListener,
  request: IncomingMessage,
  correlation: ReplyCorrelation,
  relayBuild?: string,
): Promise<ReplyFrame> {
  const outcome = await dispatch(context, listener, request, correlation);
  return observeLoopPass("request.reply", async () => {
    if (!outcome.ok)
      return guardHostFrame(context, listener, correlation, (sign) =>
        frameRefusal(context, listener, correlation, outcome.failure, sign),
      );
    try {
      const frame = await guardHostFrame(
        context,
        listener,
        correlation,
        (sign) =>
          frameReply(context, listener, correlation, outcome.value, sign),
        outcome.value,
      );
      return withRelayBuild(relayBuild, outcome.value, frame);
    } catch (cause) {
      return guardHostFrame(context, listener, correlation, (sign) =>
        frameRefusal(
          context,
          listener,
          correlation,
          requestFailure("internal-defect", undefined, cause),
          sign,
        ),
      );
    }
  });
}

// Relay lives on the viewer origin, so nothing that origin answers, an error
// included, may be framed by another page.
function unframed(
  listener: HubListener,
  relay: HubOptions["relay"],
  frame: ReplyFrame,
): ReplyFrame {
  if (!relay || (listener !== "feed" && listener !== "auth")) return frame;
  if (frame.headers.has("content-security-policy")) return frame;
  const headers = new Headers(frame.headers);
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  return { ...frame, headers };
}

function listenerServer(
  context: DispatchContext,
  listener: HubListener,
  relay: HubOptions["relay"],
): Server {
  const relayBuild =
    listener === "feed" || listener === "auth"
      ? servedRelayBuild(relay, context.serviceWorker)
      : undefined;
  // Bun's Fetch request normalizes the target and coalesces duplicate Host fields.
  // IncomingMessage retains both the wire target and the list of header fields.
  const server = createServer(
    {
      headersTimeout: 10_000,
      requestTimeout: 45_000,
      requireHostHeader: false,
    },
    async (request, response) => {
      request.on("error", () => {
        // The socket closes on transport errors, including errors after an early refusal.
      });
      const correlation: ReplyCorrelation = {};
      try {
        const frame =
          (relay && (await relayFrame(context, listener, request, relay))) ??
          (await requestFrame(
            context,
            listener,
            request,
            correlation,
            relayBuild,
          ));
        // Refusal frames are already counted. A successful frame may still
        // lose its connection before the response is written.
        if (listener === "webhooks" && frame.status < 400)
          watchWebhookReply(context, response, correlation);
        writeFrame(
          response,
          unframed(listener, relay, frame),
          !request.complete || !context.accepting(),
        );
      } catch (cause) {
        reportDefect(context.onDefect, {
          phase: "request",
          listener,
          traceId: replyTraceId(correlation),
          cause,
        });
        response.destroy();
      }
    },
  );
  // Handle parser and protocol refusals before Node can emit an unsigned reply.
  // A connection that broke off carried no request to refuse, and nobody
  // would read the reply: a proxy that drops its idle connections does so.
  server.on("clientError", (error, socket) => {
    if (brokenOff(error)) {
      socket.destroy();
      return;
    }
    // The stream ended inside a request: the sender left before it was whole.
    const check =
      (error as NodeJS.ErrnoException).code === "HPE_INVALID_EOF_STATE"
        ? "sender-left"
        : "http";
    void refusedProtocol(context, listener, undefined, check).then(
      (frame) => writeRawFrame(socket, unframed(listener, relay, frame)),
      () => socket.destroy(),
    );
  });
  const refuseTunnel = (request: IncomingMessage, socket: Duplex) => {
    void refusedProtocol(context, listener, request).then(
      (frame) => writeRawFrame(socket, unframed(listener, relay, frame)),
      () => socket.destroy(),
    );
  };
  server.on("connect", refuseTunnel);
  server.on("upgrade", refuseTunnel);
  const expect = (request: IncomingMessage, response: ServerResponse) => {
    void refusedProtocol(context, listener, request).then(
      (frame) => writeFrame(response, unframed(listener, relay, frame), true),
      () => response.destroy(),
    );
  };
  server.on("checkContinue", expect);
  server.on("checkExpectation", expect);
  return server;
}

async function bind(
  server: Server,
  listener: HubListener,
  address: HubAddress,
  reservation?: NetServer,
): Promise<Outcome<URL, Failure<"listener-bind-failed">>> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  try {
    if (reservation) {
      // Take over a socket that has been listening since before the fence moved.
      takeOver(server, reservation);
      resolve();
    } else if ("path" in address) {
      await bindUnixSocket(address.path, () => {
        server.listen(address.path, resolve);
        return promise;
      });
    } else {
      server.listen({ host: address.hostname, port: address.port }, resolve);
    }
    await promise;
    if ("path" in address) chmodSync(address.path, 0o600);
    const bound = reservation ? reservation.address() : server.address();
    if (!bound) {
      return failed(
        "listener-bind-failed",
        `Could not read the bound ${listener} address`,
      );
    }
    if (typeof bound === "string")
      return { ok: true, value: new URL(`unix://${bound}`) };
    const host = bound.family === "IPv6" ? `[${bound.address}]` : bound.address;
    return { ok: true, value: new URL(`http://${host}:${bound.port}`) };
  } catch (cause) {
    return failed(
      "listener-bind-failed",
      `Could not bind the ${listener} listener`,
      cause,
    );
  } finally {
    server.off("error", reject);
  }
}

function isNotRunning(error: Error): boolean {
  return "code" in error && error.code === "ERR_SERVER_NOT_RUNNING";
}

async function closeReservation(
  held: NetServer,
  listener: string,
): Promise<HubStopOutcome> {
  return await new Promise((resolve) => {
    try {
      held.close((error) => {
        if (error && !isNotRunning(error)) {
          resolve(
            failed(
              "listener-close-failed",
              `Could not close the ${listener} listener`,
              error,
            ),
          );
        } else {
          resolve({ ok: true, value: undefined });
        }
      });
    } catch (cause) {
      resolve(
        failed(
          "listener-close-failed",
          `Could not close the ${listener} listener`,
          cause,
        ),
      );
    }
  });
}

async function close(
  server: Server,
  listener: HubListener,
  drainMs: number,
  reservation?: NetServer,
): Promise<HubStopOutcome> {
  return await new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    function finish(outcome: HubStopOutcome) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    }
    function refused(cause: unknown) {
      finish(
        failed(
          "listener-close-failed",
          `Could not close the ${listener} listener`,
          cause,
        ),
      );
    }
    function forceClose() {
      try {
        server.closeAllConnections();
      } catch (cause) {
        refused(cause);
      }
    }
    try {
      if (reservation) {
        // The Hub's server never listened itself: the reservation accepts, and
        // ends once every connection it handed over has ended.
        server.close(() => undefined);
        server.closeIdleConnections();
        reservation.close((error) => {
          if (error && !isNotRunning(error)) refused(error);
          else finish({ ok: true, value: undefined });
        });
        if (!settled) {
          if (drainMs > 0) timer = setTimeout(forceClose, drainMs);
          else forceClose();
        }
        return;
      }
      server.close((error) => {
        if (error && !isNotRunning(error)) refused(error);
        else finish({ ok: true, value: undefined });
      });
      if (!settled) {
        server.closeIdleConnections();
        if (drainMs > 0) timer = setTimeout(forceClose, drainMs);
        else forceClose();
      }
    } catch (cause) {
      refused(cause);
    }
  });
}

function copyHandlers(handlers: HubHandlers | undefined): HubHandlers {
  return {
    host: { ...handlers?.host },
    webhooks: { ...handlers?.webhooks },
    feed: { ...handlers?.feed },
    auth: { ...handlers?.auth },
  };
}

function startupContext(options: HubOptions, accepting: () => boolean) {
  const { authMode, addresses, compatibleDigests, expectedManifestDigest } =
    checkStartup(options);
  const clock = options.now ?? (() => Temporal.Now.instant().epochMilliseconds);
  const now = () => {
    const time = clock();
    if (!isNonNegativeInteger(time)) {
      throw new HubStartupError("invalid-configuration", "Invalid Hub clock");
    }
    return time;
  };
  const hostScheme = options.hostScheme ?? "http";
  if (hostScheme !== "http" && hostScheme !== "https") {
    throw new HubStartupError(
      "invalid-configuration",
      "Invalid public Host scheme",
    );
  }
  const context: DispatchContext = {
    instanceId: options.instanceId,
    recoveryEpoch: options.recoveryEpoch,
    dashboardOrigin: options.dashboardOrigin,
    hostScheme,
    authMode,
    auth: { ...options.auth },
    handlers: copyHandlers(options.handlers),
    compatibleDigests,
    expectedManifestDigest,
    lanes: createLanes(
      options.lanes,
      () => options.authority?.isWriting?.() === true,
    ),
    challengeQuota: createChallengeQuota(),
    serviceWorker: options.serviceWorker !== false,
    quarantine: quarantineSource(options, now),
    signer: createHubReplySigner(options.signingKey),
    authority: options.authority,
    paused: options.paused,
    refusals: { waiting: 0 },
    now,
    accepting,
    onDefect: options.onDefect,
    onWebhookRefusal: options.onWebhookRefusal,
  };
  now();
  return { context, addresses };
}

/** Verify the release and recovery position, then bind isolated audience listeners. */
export async function startHub(
  options: HubOptions,
): Promise<HubStartupOutcome> {
  let accepting = false;
  const servers = new Map<HubListener, Server>();
  const listeners: Partial<Record<HubListener, URL>> = {};
  const closedReservations = new Set<string>();
  let stopping: Promise<HubStopOutcome> | undefined;
  function stop(drainMs = 0): Promise<HubStopOutcome> {
    accepting = false;
    if (stopping) return stopping;
    const reservations = options.reservations ?? {};
    const openServers = Array.from(servers);
    const openReservations = Object.entries(reservations).filter(
      ([listener]) =>
        !servers.has(listener as HubListener) &&
        !closedReservations.has(listener),
    );
    if (openServers.length === 0 && openReservations.length === 0) {
      return Promise.resolve({ ok: true, value: undefined });
    }
    const attempt = (async (): Promise<HubStopOutcome> => {
      try {
        const outcomes = await Promise.all([
          ...openServers.map(async ([listener, server]) => {
            const outcome = await close(
              server,
              listener,
              drainMs,
              reservations[listener],
            );
            if (outcome.ok) {
              servers.delete(listener);
              closedReservations.add(listener);
            }
            return outcome;
          }),
          // A reservation no listener took over still ends with this start.
          ...openReservations.map(async ([listener, held]) => {
            const outcome = await closeReservation(held, listener);
            if (outcome.ok) closedReservations.add(listener);
            return outcome;
          }),
        ]);
        const failures = outcomes.flatMap((outcome) =>
          outcome.ok ? [] : [outcome.failure],
        );
        const [first, ...rest] = failures;
        if (first === undefined) return { ok: true, value: undefined };
        if (rest.length === 0) return { ok: false, failure: first };
        return failed(
          "listener-close-failed",
          failures.map(({ reason }) => reason).join("; "),
          new AggregateError(
            failures.map(({ cause }) => cause),
            "Could not close every listener",
          ),
        );
      } finally {
        stopping = undefined;
      }
    })();
    stopping = attempt;
    return attempt;
  }
  async function rollback(
    failure: Failure<HubStartupFailureCode>,
  ): Promise<HubStartupOutcome> {
    const cleanup = await stop();
    if (!cleanup.ok) {
      return failed(
        "listener-close-failed",
        "Could not close every listener after startup failed",
        new AggregateError(
          [failure, cleanup.failure],
          "Hub startup rollback failed",
        ),
      );
    }
    return { ok: false, failure };
  }
  try {
    const { context, addresses } = startupContext(options, () => accepting);
    for (const [listener, address] of addresses) {
      const server = listenerServer(context, listener, options.relay);
      servers.set(listener, server);
      const bound = await bind(
        server,
        listener,
        address,
        options.reservations?.[listener],
      );
      if (!bound.ok) return await rollback(bound.failure);
      listeners[listener] = bound.value;
    }
  } catch (cause) {
    if (cause instanceof HubStartupError) {
      return await rollback({ code: cause.code, reason: cause.message });
    }
    reportDefect(options.onDefect, { phase: "startup", cause });
    return await rollback(
      failed("internal-defect", "The Hub could not start", cause).failure,
    );
  }
  accepting = true;
  return {
    ok: true,
    value: {
      listeners: Object.freeze(listeners) as RunningHub["listeners"],
      stop,
    },
  };
}
