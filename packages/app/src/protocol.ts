import type { ErrorEnvelope } from "@jig/protocol/contract";
import type { BrowserCalls } from "@jig/protocol/bindings/browser";
import {
  type AudienceBinding,
  createClient,
  type Wire,
} from "@jig/protocol/binding-runtime";
import {
  ROLLOUT_STATUS_PATH,
  ROLLOUT_STATUS_REPLY_SHAPE,
  type RolloutStatusReply,
} from "@jig/protocol/rolling-upgrade-viewer";

type Route =
  | "viewer.hello"
  | "viewer.snapshot"
  | "viewer.changes"
  | "work.list"
  | "work.show"
  | "work.publication.show"
  | "host.capacity"
  | "receipt.get"
  | "thread.get"
  | "request.show"
  | "viewer.token.list"
  | Mutation;

/** Calls that change Hub state, which carry the session's synchronizer token. */
export type Mutation =
  | "work.publication.decide"
  | "work.retry"
  | "work.hold"
  | "work.release"
  | "work.stop"
  | "viewer.token.issue"
  | "viewer.token.revoke";

type Reply<N extends Route> = Exclude<BrowserCalls[N]["reply"], ErrorEnvelope>;

const limits: Record<
  Route,
  readonly [timeoutMs: number, responseBytes: number]
> = {
  "viewer.hello": [2_000, 16_384],
  "viewer.snapshot": [5_000, 4_194_304],
  "viewer.changes": [40_000, 4_194_304],
  "work.list": [5_000, 1_048_576],
  "work.show": [5_000, 1_048_576],
  "work.publication.show": [2_000, 1_048_576],
  "work.publication.decide": [5_000, 16_384],
  "host.capacity": [2_000, 1_048_576],
  "receipt.get": [2_000, 524_288],
  "thread.get": [5_000, 1_048_576],
  "request.show": [2_000, 32_768],
  "viewer.token.list": [2_000, 1_048_576],
  "viewer.token.issue": [2_000, 65_536],
  "viewer.token.revoke": [2_000, 16_384],
  "work.retry": [5_000, 16_384],
  "work.hold": [5_000, 16_384],
  "work.release": [5_000, 16_384],
  "work.stop": [5_000, 16_384],
};

export class ViewerError extends Error {
  readonly code: string;
  readonly traceId: string | undefined;
  readonly retryMs: number | undefined;

  constructor(
    code: string,
    traceId?: string,
    retryMs?: number,
    cause?: unknown,
  ) {
    super(code, { cause });
    this.code = code;
    this.traceId = traceId;
    this.retryMs = retryMs;
  }
}

/** The Hub said no, or was never asked: it recorded nothing. */
export class ViewerRefusal extends ViewerError {}

export type ViewerTransport = (
  wire: Wire,
  headers: Headers,
  signal: AbortSignal,
) => Promise<Response>;

function send(
  wire: Wire,
  headers: Headers,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(wire.path, {
    method: wire.method,
    body: wire.body,
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers,
    signal,
  });
}

export async function boundedBody(
  response: Response,
  limit: number,
): Promise<string> {
  if (!response.body) return "";
  let bytes = 0;
  let body = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new ViewerError("payload-too-large");
    body += decoder.decode(chunk, { stream: true });
  }
  return body + decoder.decode();
}

export function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

/** Codes the Hub may send although it recorded the change or still may. */
const inconclusive: ReadonlySet<string> = new Set([
  "deadline-passed",
  "internal-defect",
  "recovery-paused",
]);

function refusalOf(answer: ErrorEnvelope, unauthorized: boolean): ViewerError {
  const { meta, payload } = answer;
  const Failure = inconclusive.has(payload.code) ? ViewerError : ViewerRefusal;
  return new Failure(
    unauthorized ? "unauthorized" : payload.code,
    meta?.traceId ?? payload.traceId,
    payload.retryMs ?? meta?.retryMs ?? undefined,
  );
}

function unreadable(
  result: { readonly code: string },
  unauthorized: boolean,
  unseen: boolean,
): ViewerError {
  const code = unauthorized ? "unauthorized" : result.code;
  const Failure = unseen ? ViewerRefusal : ViewerError;
  return new Failure(code, undefined, undefined, result);
}

export class ViewerProtocol {
  readonly #transport: ViewerTransport;
  readonly #binding: AudienceBinding<BrowserCalls>;

  constructor(
    binding: AudienceBinding<BrowserCalls>,
    transport: ViewerTransport = send,
  ) {
    this.#binding = binding;
    this.#transport = transport;
  }

  async read<N extends Route>(
    kind: N,
    payload: BrowserCalls[N]["request"]["payload"],
    capabilities: readonly string[],
    signal: AbortSignal,
    csrfToken?: string,
  ): Promise<Reply<N>> {
    const [timeoutMs, responseBytes] = limits[kind];
    const id = `r-${randomHex(16)}`;
    const headers = new Headers({
      "content-type": "application/json",
      traceparent: `00-${randomHex(16)}-${randomHex(8)}-01`,
    });
    if (csrfToken !== undefined) headers.set("x-jig-csrf", csrfToken);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let status: number | undefined;
    let asked = false;
    const client = createClient(
      this.#binding,
      { versions: [1], capabilities },
      async (wire) => {
        asked = true;
        const response = await this.#transport(wire, headers, deadline);
        status = response.status;
        return boundedBody(response, responseBytes);
      },
      { listener: "auth" },
    );
    const request = { kind, v: 1, id, payload } as BrowserCalls[N]["request"];
    const result = await client.call(kind, request);
    deadline.throwIfAborted();
    const unauthorized = status === 401 || status === 403;
    if (!result.ok)
      throw unreadable(result, unauthorized, unauthorized || !asked);
    const answer = result.message;
    const unaddressed = answer.kind === "error" && !answer.replyTo;
    if (answer.replyTo !== id && !unaddressed)
      throw new ViewerError("invalid-reply");
    if (answer.kind === "error")
      // A refused change names its own reason and keeps the session.
      throw refusalOf(answer, unauthorized && csrfToken === undefined);
    if (status === undefined || status < 200 || status >= 300)
      throw new ViewerError(unauthorized ? "unauthorized" : "invalid-reply");
    return answer as Reply<N>;
  }

  /** Reads redacted rolling-upgrade status scoped to the viewer's grant. */
  async rolloutStatus(
    installationId: string | undefined,
    signal: AbortSignal,
    csrfToken?: string,
  ): Promise<RolloutStatusReply> {
    const id = `r-${randomHex(16)}`;
    const headers = new Headers({
      "content-type": "application/json",
      traceparent: `00-${randomHex(16)}-${randomHex(8)}-01`,
    });
    if (csrfToken !== undefined) headers.set("x-jig-csrf", csrfToken);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const wire: Wire = {
      method: "POST",
      path: ROLLOUT_STATUS_PATH,
      listener: "auth",
      direction: "client-to-hub",
      body: JSON.stringify({
        kind: "rollout.status",
        v: 1,
        id,
        payload: installationId ? { installationId } : {},
      }),
    };
    const response = await this.#transport(wire, headers, deadline);
    const raw = await boundedBody(response, 1_048_576);
    deadline.throwIfAborted();
    return parseRolloutStatusReply(response.status, raw, id);
  }
}

function parseRolloutStatusReply(
  status: number,
  raw: string,
  id: string,
): RolloutStatusReply {
  const unauthorized = status === 401 || status === 403;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (status === 404) throw new ViewerRefusal("not-found");
    throw new ViewerError(unauthorized ? "unauthorized" : "invalid-reply");
  }
  const isErrorEnvelope =
    typeof parsed === "object" &&
    parsed !== null &&
    "kind" in parsed &&
    parsed.kind === "error";
  if (isErrorEnvelope) {
    throw refusalOf(parsed as ErrorEnvelope, unauthorized);
  }
  if (status === 404) throw new ViewerRefusal("not-found");
  if (status < 200 || status >= 300) {
    throw new ViewerError(unauthorized ? "unauthorized" : "invalid-reply");
  }
  const checked = ROLLOUT_STATUS_REPLY_SHAPE(parsed, "rollout.status");
  if (!checked.ok || checked.value.replyTo !== id) {
    throw new ViewerError("invalid-reply");
  }
  return checked.value;
}

function refusalReason(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  if (!("ok" in cause) || cause.ok !== false) return undefined;
  if (!("reason" in cause) || typeof cause.reason !== "string")
    return undefined;
  return cause.reason;
}

export function diagnosticDetail(error: unknown): string | undefined {
  // A refusal reason is fixed text except the JSON parser message, which
  // can echo the reply; keep only the route and fixed description.
  if (!(error instanceof ViewerError)) return undefined;
  const reason = refusalReason(error.cause);
  if (reason === undefined) return undefined;
  const parser = ": the message is not JSON";
  const at = reason.indexOf(parser);
  const safe = at === -1 ? reason : reason.slice(0, at + parser.length);
  return `${error.code}: ${safe}`;
}

export function diagnostic(error: unknown, fallback: string): string {
  // Keep reply bodies, request details and browser exception messages out
  // of diagnostics. A trace ID or failure class is safe to show.
  if (error instanceof ViewerError)
    return `${fallback} (${error.code})${error.traceId ? ` Trace ${error.traceId}.` : ""}`;
  if (error instanceof DOMException && error.name === "TimeoutError")
    return `${fallback} Request timed out.`;
  return error instanceof TypeError
    ? `${fallback} Connection failed.`
    : fallback;
}
