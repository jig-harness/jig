import { tokenCalls, type TokenCalls } from "@jig/protocol/bindings/token";
import {
  isJsonObject,
  isViewerError,
  type Peer,
  readReply,
  readViewerBody,
  ViewerBodyEncodingError,
  viewerDeadlineMs,
  viewerError,
  viewerReplyLimit,
  writeRequest,
} from "@jig/protocol/bindings/cli";
import {
  ACTIVE_WORK_HEADER,
  type ErrorEnvelope,
  type ViewerHelloReply,
  TOKEN_AGENT_HEADER,
  WORK_TIMING_ACCEPT,
} from "@jig/protocol/contract";
import { NEWER_ENTRIES_HEADER, TASKS_HEADER } from "@jig/protocol/topic-calls";
import { cliRequest, requestProblem, type Route } from "./arguments.ts";

type Reply<R extends Route> = Exclude<TokenCalls[R]["reply"], ErrorEnvelope>;

export type HubCall<R extends Route> =
  | { ok: true; reply: Reply<R>; expiresAt: number }
  | { ok: false; error: ErrorEnvelope };

/** What a greeting asks the Hub to include besides the greeting itself. */
export interface HelloOptions {
  /** The repositories this token may see, as the Hub names them. */
  readonly repositories?: boolean;
}

export interface HubClient {
  hello: (options?: HelloOptions) => Promise<HubCall<"viewer.hello">>;
  call: <R extends Route>(route: R, request: unknown) => Promise<HubCall<R>>;
}

function failure<R extends Route>(
  code: ErrorEnvelope["payload"]["code"],
  reason: string,
): HubCall<R> {
  return { ok: false, error: viewerError(code, reason) };
}

function profile(env: NodeJS.ProcessEnv) {
  let url: URL;
  try {
    url = new URL(env.JIG_HUB_URL ?? "");
  } catch {
    return {
      error: viewerError(
        "invalid-request",
        "Set JIG_HUB_URL to the trusted Hub origin.",
      ),
    };
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    return {
      error: viewerError(
        "invalid-request",
        "JIG_HUB_URL must be an HTTPS origin or an HTTP loopback origin.",
      ),
    };
  const token = env.JIG_HUB_TOKEN;
  if (token === undefined || !/^[A-Za-z0-9_-]{1,4096}$/.test(token))
    return {
      error: viewerError(
        "unauthorized",
        "Set JIG_HUB_TOKEN to a scoped viewer token.",
      ),
    };
  const instance = env.JIG_HUB_INSTANCE_ID;
  if (instance !== undefined && !/^[A-Za-z0-9._-]{1,128}$/.test(instance))
    return {
      error: viewerError(
        "invalid-request",
        "JIG_HUB_INSTANCE_ID is not a valid Hub instance ID.",
      ),
    };
  return { url, token, instance };
}

function unavailable<R extends Route>(status: number): HubCall<R> {
  if (status === 401)
    return failure("unauthorized", "The Hub rejected the viewer credential.");
  if (status === 403)
    return failure("outside-scope", "The Hub denied viewer access.");
  return failure(
    "dependency-unavailable",
    "The Hub returned an invalid response.",
  );
}

interface HubClock {
  readonly now: () => number;
  latestOffset?: number;
}

function grantDeadline(
  payload: unknown,
  sentAt: number,
  receivedAt: number,
  clock: HubClock,
): number {
  if (
    !isJsonObject(payload) ||
    typeof payload.grantExpiresAtMs !== "number" ||
    typeof payload.serverTimeMs !== "number"
  )
    return Number.POSITIVE_INFINITY;
  const { grantExpiresAtMs, serverTimeMs } = payload;
  if (grantExpiresAtMs <= serverTimeMs) return receivedAt;

  // The Hub stamps the reply between send and header arrival. Use the tighter
  // upper offset bound from the short hello while subsequent samples agree
  // with it. A held poll's full duration is only a fallback on a clock step.
  const lower = serverTimeMs - receivedAt;
  const upper = serverTimeMs + 1 - sentAt;
  const previous = clock.latestOffset;
  const bounded =
    previous === undefined || lower > previous
      ? upper
      : Math.min(previous, upper);
  clock.latestOffset = bounded;
  return grantExpiresAtMs - bounded;
}

function decodeError<R extends Route>(
  response: Response,
  error: ErrorEnvelope,
  requestId: unknown,
  token: string,
): HubCall<R> {
  if (
    response.ok ||
    (error.replyTo !== undefined && error.replyTo !== requestId)
  )
    return unavailable(response.status);
  const reason = error.payload.reason.replaceAll(token, "[redacted]");
  return {
    ok: false,
    error: { ...error, payload: { ...error.payload, reason } },
  };
}

async function decodeReply<R extends Route>(
  route: R,
  response: Response,
  requestId: unknown,
  token: string,
  started: number,
  clock: HubClock,
  signal: AbortSignal,
): Promise<HubCall<R>> {
  const received = clock.now();
  let text: string | null;
  try {
    text = await readViewerBody(response, viewerReplyLimit(route), signal);
  } catch (error) {
    if (signal.aborted) throw error;
    return error instanceof ViewerBodyEncodingError
      ? failure("internal-defect", "The Hub response contained invalid UTF-8.")
      : failure(
          "dependency-unavailable",
          "Could not read the Hub response body.",
        );
  }
  if (text === null) return unavailable(response.status);
  const decoded = readReply(tokenCalls, route, text);
  if (!decoded.ok) return unavailable(response.status);
  if (isViewerError(decoded.message))
    return decodeError(response, decoded.message, requestId, token);
  const answer = decoded.message as Reply<R>;
  if (
    !response.ok ||
    (requestId !== undefined &&
      (!("replyTo" in answer) || answer.replyTo !== requestId))
  )
    return unavailable(response.status);
  const expiresAt = grantDeadline(answer.payload, started, received, clock);
  if (expiresAt <= clock.now())
    return failure("grant-stale", "The viewer grant expired before delivery.");
  return { ok: true, reply: answer, expiresAt };
}

/** The binding validates before sending and after reading. Every attempt is bounded. */
export function connectHub(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  now: () => number = () => performance.now(),
): { client: HubClient } | { error: ErrorEnvelope } {
  const configuration = profile(env);
  if ("error" in configuration) return { error: configuration.error };
  const { url, token } = configuration;
  let instance = configuration.instance;
  let peer: Peer = { versions: [1] };
  const clock: HubClock = { now };

  async function call<R extends Route>(
    route: R,
    request: unknown,
    extraHeaders: Readonly<Record<string, string>> = {},
  ): Promise<HubCall<R>> {
    const invalid = requestProblem(route, request);
    if (invalid) return { ok: false, error: invalid };
    const written = writeRequest(tokenCalls, route, request, peer, {
      listener: "feed",
    });
    if (!written.ok)
      return failure(
        written.code === "invalid-reply"
          ? "dependency-unavailable"
          : written.code,
        written.reason,
      );
    const deadline = AbortSignal.timeout(viewerDeadlineMs(route));
    const requestSignal = AbortSignal.any([signal, deadline]);
    const started = clock.now();
    const { method, path, body } = written.wire;
    let response: Response;
    try {
      response = await fetch(new URL(path, url), {
        method,
        ...(body ? { body } : {}),
        headers: {
          accept: WORK_TIMING_ACCEPT,
          "x-jig-shown-occurrence": "1",
          "x-jig-work-run-facts": "1",
          [TOKEN_AGENT_HEADER]: "1",
          [TASKS_HEADER]: "1",
          [NEWER_ENTRIES_HEADER]: "1",
          authorization: `Bearer ${token}`,
          ...extraHeaders,
          ...(body ? { "content-type": "application/json" } : {}),
          ...(instance === undefined ? {} : { "x-jig-instance-id": instance }),
        },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: requestSignal,
      });
    } catch {
      return requestSignal.aborted
        ? failure("deadline-passed", "The Hub request reached its deadline.")
        : failure("dependency-unavailable", "The Hub connection failed.");
    }
    const requestId = isJsonObject(request) ? request.id : undefined;
    try {
      return await decodeReply(
        route,
        response,
        requestId,
        token,
        started,
        clock,
        requestSignal,
      );
    } catch {
      return requestSignal.aborted
        ? failure("deadline-passed", "The Hub request reached its deadline.")
        : failure("internal-defect", "The Hub reply could not be processed.");
    }
  }

  async function hello(
    options: HelloOptions = {},
  ): Promise<HubCall<"viewer.hello">> {
    const result = await call(
      "viewer.hello",
      cliRequest("viewer.hello", {
        clientKind: "cli",
        protocolVersions: [1],
      }),
      options.repositories ? { [ACTIVE_WORK_HEADER]: "1" } : {},
    );
    if (!result.ok) return result;
    const { instanceId, capabilities }: ViewerHelloReply["payload"] =
      result.reply.payload;
    if (instance !== undefined && instance !== instanceId)
      return failure<"viewer.hello">(
        "instance-mismatch",
        "The Hub instance differs from the selected profile.",
      );
    instance = instanceId;
    peer = { versions: [1], capabilities };
    return result;
  }

  return { client: { hello, call } };
}
