import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { type DispatchContext, dispatch } from "./server/dispatch.ts";
import { createChallengeQuota, createLanes } from "./server/lanes.ts";
import { RequestRefusal } from "./server/refusal.ts";
import {
  frameRefusal,
  type ReplyCorrelation,
  type ReplyFrame,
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
  RunningHub,
} from "./server/types.ts";
import { readHeaders } from "./server/wire.ts";

export { HubStartupError } from "./server/startup.ts";
export type {
  HostCredential,
  HostNonce,
  HubAddress,
  HubAuth,
  HubAuthMode,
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
  const headers = Object.fromEntries(frame.headers);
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

function refusedProtocol(
  context: DispatchContext,
  listener: HubListener,
  request?: IncomingMessage,
): ReplyFrame {
  const correlation: ReplyCorrelation = {};
  if (request?.method) correlation.method = request.method;
  if (request && listener === "host") {
    try {
      const nonce = hostSignatureNonce(readHeaders(request));
      if (nonce !== undefined) correlation.nonce = nonce;
    } catch (error) {
      if (!(error instanceof RequestRefusal)) throw error;
    }
  }
  return frameRefusal(
    context,
    listener,
    correlation,
    new RequestRefusal("invalid-request"),
  );
}

function listenerServer(
  context: DispatchContext,
  listener: HubListener,
): Server {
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
      const frame = await dispatch(context, listener, request);
      writeFrame(response, frame, !request.complete);
    },
  );
  // Handle parser and protocol refusals before Node can emit an unsigned reply.
  server.on("clientError", (_error, socket) => {
    writeRawFrame(socket, refusedProtocol(context, listener));
  });
  server.on("connect", (request, socket) => {
    writeRawFrame(socket, refusedProtocol(context, listener, request));
  });
  server.on("upgrade", (request, socket) => {
    writeRawFrame(socket, refusedProtocol(context, listener, request));
  });
  const expect = (request: IncomingMessage, response: ServerResponse) => {
    writeFrame(response, refusedProtocol(context, listener, request), true);
  };
  server.on("checkContinue", expect);
  server.on("checkExpectation", expect);
  return server;
}

async function bind(server: Server, address: HubAddress): Promise<URL> {
  return await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: address.hostname, port: address.port }, () => {
      server.off("error", reject);
      const bound = server.address();
      if (!bound || typeof bound === "string") {
        reject(
          new HubStartupError(
            "invalid-configuration",
            "Could not read the bound listener address",
          ),
        );
        return;
      }
      const host =
        bound.family === "IPv6" ? `[${bound.address}]` : bound.address;
      resolve(new URL(`http://${host}:${bound.port}`));
    });
  });
}

async function close(server: Server): Promise<void> {
  return await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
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

/** Verify the release and recovery position, then bind isolated audience listeners. */
export async function startHub(options: HubOptions): Promise<RunningHub> {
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
  let accepting = false;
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
    lanes: createLanes(options.lanes),
    challengeQuota: createChallengeQuota(),
    quarantineActive: options.startup.recovery.quarantineActive,
    quarantineEndsAtMs: options.startup.recovery.quarantineEndsAtMs,
    signer: createHubReplySigner(options.signingKey),
    now,
    accepting: () => accepting,
  };
  now();
  const servers: Server[] = [];
  const listeners: Partial<Record<HubListener, URL>> = {};
  let stopped: Promise<void> | undefined;
  function stop(): Promise<void> {
    accepting = false;
    stopped ??= Promise.all(servers.map(close)).then(() => undefined);
    return stopped;
  }
  try {
    for (const [listener, address] of addresses) {
      const server = listenerServer(context, listener);
      servers.push(server);
      listeners[listener] = await bind(server, address);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  accepting = true;
  return {
    listeners: Object.freeze(listeners) as RunningHub["listeners"],
    stop,
  };
}
