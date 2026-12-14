import { MAX_HOST_BODY_BYTES } from "../core/host-read-size.ts";
/** The sole host transport for the hub. Trust an answer only after checking its key and request nonce. */
import { Buffer } from "node:buffer";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { BudgetGovernor } from "../../shared/outbound/budget.ts";
import type { OutboundFailure } from "../../shared/outbound/failure.ts";
import {
  type HttpRequest,
  sendServiceHttp,
  serviceOrigin,
} from "../../shared/outbound/http.ts";
import { CHANGES_DEADLINE_MS } from "../core/change-request.ts";
import {
  KEY_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  signedBody,
} from "../core/host-wire.ts";

/** Without a pin, only the first enrollment request can discover the hub's identity. */
export interface HubTarget {
  url: string;
  fingerprint?: string;
}

interface HubCallOptions {
  credential?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  governor?: BudgetGovernor;
  /** Repository whose dispatch read can fail independently of other repositories. */
  readRepository?: string;
}

type HubCallResult<T> =
  | { ok: true; value: { body: T; fingerprint: string } }
  | {
      ok: false;
      failure: OutboundFailure & {
        protocolCode?: string;
        /** A signed refusal's `error` object, for the fields beside its code. */
        protocolDetail?: Record<string, unknown>;
      };
    };

const CALL_DEADLINE_MS = 2_000;

/** A call that the hub may hold has a longer ceiling than the others: `changes` waits for something to move. */
function callCeilingMs(call: string): number {
  return call === "changes" ? CHANGES_DEADLINE_MS : CALL_DEADLINE_MS;
}

export function isHubFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function hubOrigin(raw: string): Outcome<URL, "invalid"> {
  return serviceOrigin(raw);
}

async function boundedBody(response: Response): Promise<string | number> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done)
        return new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(Buffer.concat(chunks, size));
      size += value.byteLength;
      if (size > MAX_HOST_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        return size;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function signedBy(
  response: Response,
  nonce: string,
  body: string,
  pin: string | undefined,
): string | null {
  const publicKey = response.headers.get(KEY_HEADER);
  const signature = response.headers.get(SIGNATURE_HEADER);
  if (
    publicKey === null ||
    signature === null ||
    !/^[A-Za-z0-9_-]{59}$/.test(publicKey) ||
    !/^[A-Za-z0-9_-]{86}$/.test(signature)
  )
    return null;
  try {
    const bytes = Buffer.from(publicKey, "base64url");
    const fingerprint = createHash("sha256").update(bytes).digest("hex");
    if (pin !== undefined && fingerprint !== pin) return null;
    const key = createPublicKey({ key: bytes, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") return null;
    const message = Buffer.from(signedBody(nonce, response.status, body));
    return verify(null, message, key, Buffer.from(signature, "base64url"))
      ? fingerprint
      : null;
  } catch (error) {
    swallow(error, "the hub's public signing key could not be read");
    return null;
  }
}

function refusalCode(body: unknown): string | undefined {
  if (!isMapping(body) || !isMapping(body.error)) return undefined;
  const code = body.error.code;
  return typeof code === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(code)
    ? code
    : undefined;
}

/**
 * The retry time a signed refusal body names, whole milliseconds from now;
 * `undefined` when it names none. The signature covers the body, so this is
 * the one retry time the transport trusts — the `Retry-After` header is not
 * signed and never reaches a failure.
 */
function refusalRetryMs(body: unknown): number | undefined {
  if (!isMapping(body) || !isMapping(body.error)) return undefined;
  const retryMs = body.error.retryMs;
  return typeof retryMs === "number" &&
    Number.isSafeInteger(retryMs) &&
    retryMs >= 0
    ? retryMs
    : undefined;
}

function httpRequest(
  url: URL,
  nonce: string,
  operation: string,
  body: string,
  options: HubCallOptions,
): HttpRequest {
  const {
    credential,
    timeoutMs,
    readRepository: _readRepository,
    ...transport
  } = options;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    [NONCE_HEADER]: nonce,
  };
  if (credential !== undefined) headers.authorization = `Bearer ${credential}`;
  return {
    ...transport,
    system: "hub",
    destination: "the hub",
    operation,
    url: url.href,
    headers,
    body,
    timeoutMs: Math.min(
      timeoutMs ?? CALL_DEADLINE_MS,
      callCeilingMs(operation),
    ),
  };
}

async function verifiedBody<T>(
  response: Response,
  nonce: string,
  pin: string | undefined,
): Promise<HubCallResult<T>> {
  const raw = await boundedBody(response);
  if (typeof raw === "number")
    return failed(
      "too-costly",
      `the hub answer exceeds 1 MiB (read at least ${raw} bytes)`,
    );
  const fingerprint = signedBy(response, nonce, raw, pin);
  if (fingerprint === null)
    return failed(
      "unreachable",
      "the hub gave no answer signed for this request by its expected key",
    );
  try {
    const body: unknown = JSON.parse(raw);
    return ok({ body: body as T, fingerprint });
  } catch {
    return failed("invalid", "the signed hub answer is not JSON");
  }
}

/** One request with no retry. A fresh nonce makes a cached answer unusable. */
export async function callHub<T>(
  target: HubTarget,
  call: string,
  body: unknown,
  options: HubCallOptions = {},
): Promise<HubCallResult<T>> {
  const origin = hubOrigin(target.url);
  if (!origin.ok) return origin;
  if (!/^[a-z][a-z-]+$/.test(call))
    return failed("invalid", "invalid hub call name");
  if (
    target.fingerprint === undefined &&
    (call !== "join" || options.credential !== undefined)
  )
    return failed("invalid", "this hub call requires a pinned identity");
  if (target.fingerprint !== undefined && !isHubFingerprint(target.fingerprint))
    return failed("invalid", "invalid hub fingerprint");
  const nonce = randomBytes(24).toString("base64url");
  const payload = JSON.stringify(body);
  if (payload === undefined || Buffer.byteLength(payload) > MAX_HOST_BODY_BYTES)
    return failed(
      "too-costly",
      "the hub request must carry JSON of at most 1 MiB",
    );
  let protocolCode: string | undefined;
  let protocolDetail: Record<string, unknown> | undefined;
  const answer = await sendServiceHttp(
    httpRequest(
      new URL(`/v1/${call}`, origin.value),
      nonce,
      call,
      payload,
      options,
    ),
    origin.value,
    async (response) => {
      const verified = await verifiedBody<T>(
        response,
        nonce,
        target.fingerprint,
      );
      if (verified.ok && !response.ok) {
        protocolCode = refusalCode(verified.value.body);
        const body: unknown = verified.value.body;
        if (
          protocolCode !== undefined &&
          isMapping(body) &&
          isMapping(body.error)
        )
          protocolDetail = body.error;
      }
      return verified;
    },
    {
      ...(call === "read" && options.readRepository !== undefined
        ? { unansweredScope: options.readRepository }
        : {}),
      signedRetryMs: ({ body }) => refusalRetryMs(body),
    },
  );
  if (answer.ok || protocolCode === undefined) return answer;
  return {
    ok: false,
    failure: {
      ...answer.failure,
      protocolCode,
      ...(protocolDetail === undefined ? {} : { protocolDetail }),
    },
  };
}
