// Scope: a host's requests to the one hub it trusts. The hub's key fingerprint
// is pinned before the first request, and no reply counts until its signature,
// instance, epoch, nonce and bytes all verify under that key.
import { createHash, type KeyObject, randomBytes, verify } from "node:crypto";
import {
  type EpochCurrentReply,
  isEpochCurrentReply,
  isErrorEnvelope,
} from "./contract/entry.ts";
import {
  hubReplyBytes,
  keyFingerprint,
  readPublicKey,
  signHostRequest,
} from "./host-proof.ts";
import { EnrollmentFailure, HubRefusal } from "./enrollment-failure.ts";

export interface HubPin {
  readonly hubUrl: string;
  readonly instanceId: string;
  readonly hubKeyFingerprint: string;
}

/** The identity that signs the requests of an enrolled host. */
export interface HostSigner {
  readonly credentialId: string;
  readonly incarnation: string;
  readonly authorityGeneration: number;
  readonly key: KeyObject;
}

type Guard<T> = (value: unknown) => value is T;

const REPLY_LIMIT = 1_048_576;
const DEADLINE_MS = 10_000;
const SIGNATURE_SECONDS = 60;

/** How long one request may take, and what else ends it. */
export interface RequestLimits {
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
}

/** A signed request's limits, and the refusal its caller expects. A reply
 * the hub sends with HTTP 403 or 409 counts only as an error envelope or as
 * a message that `refusal` accepts. */
export interface SignedOptions extends RequestLimits {
  readonly refusal?: Guard<unknown>;
}

export interface HostClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<unknown>;
}

export const randomToken = (size = 32) =>
  randomBytes(size).toString("base64url");
export const randomId = () => randomBytes(16).toString("hex");

/** Only HTTPS, or HTTP that never leaves this machine. */
export function hubOrigin(value: string): string | undefined {
  const url = URL.parse(value);
  if (!url) return undefined;
  const local =
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  return (url.protocol === "https:" || local) && url.href === `${url.origin}/`
    ? url.origin
    : undefined;
}

const unverified = (what: string) =>
  new EnrollmentFailure(
    "unverified-reply",
    `The reply did not come from the pinned hub: ${what}`,
  );

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw unverified("it is not JSON");
  }
}

/** What an unsigned reply says, for a person only: nobody proved who sent it.
 * A paused hub cannot sign, because another one may have taken its place. */
function unsignedProblem(status: number, bytes: Buffer): string {
  try {
    const message: unknown = JSON.parse(bytes.toString("utf8"));
    if (
      status === 503 &&
      isErrorEnvelope(message) &&
      message.payload.code === "recovery-paused"
    )
      return "it is not signed, and says that the hub is paused (recovery-paused)";
  } catch {
    // Whoever sent it, it is no message of a hub.
  }
  return "it is not signed";
}

/** The expected message of a reply that verified, or the hub's refusal. */
function answer<T>(body: string, isReply: Guard<T>): T {
  const message = parsed(body);
  if (isErrorEnvelope(message)) {
    const { code, reason, retryMs } = message.payload;
    // The hub names the wait in the meta that every reply carries.
    const waitMs = retryMs ?? message.meta?.retryMs ?? undefined;
    throw new HubRefusal(code, reason, waitMs);
  }
  if (!isReply(message)) throw unverified("it is not the expected answer");
  return message;
}

export function createHubClient(
  pin: HubPin,
  clock: Pick<HostClock, "now">,
  knownEpoch = 0,
) {
  let recoveryEpoch = knownEpoch;
  let hubKey = "";

  async function post(
    path: string,
    body: string,
    headers: Readonly<Record<string, string>>,
    { deadlineMs = DEADLINE_MS, signal }: RequestLimits = {},
  ) {
    const deadline = AbortSignal.timeout(deadlineMs);
    try {
      const response = await fetch(`${pin.hubUrl}${path}`, {
        method: "POST",
        body,
        headers: { "Content-Type": "application/json", ...headers },
        redirect: "error",
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.byteLength;
        if (size > REPLY_LIMIT) throw unverified("it is too large");
        chunks.push(chunk);
      }
      return { response, bytes: Buffer.concat(chunks) };
    } catch (cause) {
      if (cause instanceof EnrollmentFailure) throw cause;
      throw new EnrollmentFailure(
        "hub-unreachable",
        "The hub did not answer",
        cause,
      );
    }
  }

  /** The body of a reply the pinned key signed for this very request. */
  function verified(
    response: Response,
    bytes: Buffer,
    nonce: string,
    refusal?: Guard<unknown>,
  ): string {
    const field = (name: string) => response.headers.get(name) ?? "";
    const wireKey = field("x-jig-public-key");
    const key = readPublicKey("Ed25519", wireKey);
    const epoch = Number(field("x-jig-recovery-epoch"));
    const digest = createHash("sha256").update(bytes).digest("base64");
    if (!wireKey) throw unverified(unsignedProblem(response.status, bytes));
    if (!key || keyFingerprint(wireKey) !== pin.hubKeyFingerprint)
      throw unverified("another key signed it");
    for (const [name, expected, problem] of [
      ["x-jig-instance-id", pin.instanceId, "it names another instance"],
      ["x-jig-nonce", nonce, "it answers another request"],
      ["content-digest", `sha-256=:${digest}:`, "its content was changed"],
    ] as const)
      if (field(name) !== expected) throw unverified(problem);
    const signed = hubReplyBytes({
      instanceId: pin.instanceId,
      recoveryEpoch: epoch,
      nonce,
      kind: field("x-jig-op"),
      version: Number(field("x-jig-version")),
      status: response.status,
      body: bytes,
    });
    if (
      !Number.isSafeInteger(epoch) ||
      !verify(
        null,
        signed,
        key,
        Buffer.from(field("x-jig-signature"), "base64url"),
      )
    )
      throw unverified("its signature is invalid");
    if (epoch < recoveryEpoch)
      throw unverified("it comes from before the hub's last recovery");
    const body = bytes.toString("utf8");
    const { status } = response;
    if (status !== 200) {
      const message = parsed(body);
      if (
        !isErrorEnvelope(message) &&
        !((status === 403 || status === 409) && refusal?.(message))
      )
        throw unverified(`HTTP ${status} cannot carry a success reply`);
    }
    recoveryEpoch = epoch;
    hubKey = wireKey;
    return body;
  }

  /** A request the hub answers over a fresh challenge, without a credential. */
  async function challenged<T>(
    path: string,
    message: { readonly id: string },
    challenge: string,
    isReply: Guard<T>,
    limits?: RequestLimits,
  ): Promise<T> {
    const { response, bytes } = await post(
      path,
      JSON.stringify(message),
      { "X-Jig-Recovery-Epoch": String(recoveryEpoch) },
      limits,
    );
    // A proxy, or a hub out of time, names no request. A paused hub says so.
    if (
      response.status >= 500 &&
      !response.headers.get("x-jig-nonce") &&
      !bytes.includes("recovery-paused")
    )
      throw new EnrollmentFailure(
        "hub-unreachable",
        "The hub did not answer in time: it is not signed for this request",
      );
    return answer(verified(response, bytes, challenge), isReply);
  }

  async function fetchEpoch(
    limits?: RequestLimits,
  ): Promise<EpochCurrentReply["payload"]> {
    const challenge = randomToken();
    const { payload } = await challenged(
      "/v1/epoch",
      {
        kind: "epoch.fetch",
        v: 1,
        id: randomId(),
        payload: { challenge, expectedInstanceId: pin.instanceId },
      } as { id: string },
      challenge,
      isEpochCurrentReply,
      limits,
    );
    return payload;
  }

  async function signedOnce(
    path: string,
    body: string,
    signer: HostSigner,
    limits?: SignedOptions,
  ): Promise<string> {
    const nonce = randomToken();
    const createdSec = Math.floor(clock.now() / 1_000);
    const digest = createHash("sha256").update(body).digest("base64");
    const identity = {
      "content-digest": `sha-256=:${digest}:`,
      "x-jig-instance-id": pin.instanceId,
      "x-jig-credential-id": signer.credentialId,
      "x-jig-incarnation": signer.incarnation,
      "x-jig-authority-generation": String(signer.authorityGeneration),
      "x-jig-recovery-epoch": String(recoveryEpoch),
    };
    const signature = signHostRequest(
      {
        "@method": "POST",
        "@authority": new URL(pin.hubUrl).host,
        "@path": path,
        "@query": "?",
        ...identity,
      },
      { createdSec, expiresSec: createdSec + SIGNATURE_SECONDS, nonce },
      signer.key,
    );
    const { response, bytes } = await post(
      path,
      body,
      { ...identity, ...signature },
      limits,
    );
    return verified(response, bytes, nonce, limits?.refusal);
  }

  /** One signed request and its reply, refusals included. A hub that recovered
   * since the last one first tells its new epoch, and a signature whose window
   * passed in flight is signed again once with a fresh clock, all within one
   * shared deadline. */
  async function exchange(
    path: string,
    body: string,
    signer: HostSigner,
    limits?: SignedOptions,
  ): Promise<string> {
    const deadline = AbortSignal.timeout(limits?.deadlineMs ?? DEADLINE_MS);
    const signal = limits?.signal
      ? AbortSignal.any([deadline, limits.signal])
      : deadline;
    const shared: SignedOptions = { ...limits, signal };
    let fetchedEpoch = false;
    let resigned = false;
    for (;;) {
      const reply = await signedOnce(path, body, signer, shared);
      const message = parsed(reply);
      if (!isErrorEnvelope(message)) return reply;
      if (message.payload.code === "stale-recovery-epoch" && !fetchedEpoch) {
        fetchedEpoch = true;
        await fetchEpoch(shared);
        continue;
      }
      if (message.payload.code === "signature-expired" && !resigned) {
        resigned = true;
        continue;
      }
      return reply;
    }
  }

  return {
    epoch: () => recoveryEpoch,
    /** The pinned key itself, once a reply proved it. */
    hubKey: () => hubKey,
    fetchEpoch,
    challenged,

    exchange,

    /** One signed request, answered with the expected message. */
    async signed<T>(
      path: string,
      message: { readonly id: string },
      signer: HostSigner,
      isReply: Guard<T>,
      limits?: SignedOptions,
    ): Promise<T> {
      return answer(
        await exchange(path, JSON.stringify(message), signer, limits),
        isReply,
      );
    },
  };
}

export type HubClient = ReturnType<typeof createHubClient>;
