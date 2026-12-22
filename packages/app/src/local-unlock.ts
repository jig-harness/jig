// Scope: the key that protects credentials at rest (ADR-0023). WebAuthn's
// pseudorandom function (PRF) extension returns secret bytes bound to one
// device credential after the device checks the person. The bytes become a
// non-extractable encryption key and are erased.

export type UnlockFault = "unavailable" | "cancelled" | "damaged";

export class UnlockError extends Error {
  readonly code: UnlockFault;
  constructor(code: UnlockFault, cause?: unknown) {
    super(code, { cause });
    this.code = code;
  }
}

/** The public parts that ask the device for the same key again. */
export interface UnlockHandle {
  readonly id: string;
  readonly salt: string;
}
export interface Sealed {
  readonly iv: string;
  readonly data: string;
}
export interface UnlockKey {
  seal(plain: string, context: string): Promise<Sealed>;
  open(sealed: Sealed, context: string): Promise<string>;
}
export interface LocalUnlock {
  /** Makes a device credential, and returns it only after a full trial. */
  enroll(signal: AbortSignal): Promise<{
    handle: UnlockHandle;
    key: UnlockKey;
  }>;
  open(handle: UnlockHandle, signal: AbortSignal): Promise<UnlockKey>;
}

const INFO = new TextEncoder().encode("jig-relay/credentials/v1");
const PROMPT_MS = 120_000;
const USER_VERIFIED = 0x04;

function random(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function toBase64Url(bytes: Uint8Array): string {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.fromBase64(value, { alphabet: "base64url" });
}

async function keyFrom(secret: Uint8Array<ArrayBuffer>): Promise<UnlockKey> {
  let key: CryptoKey;
  try {
    const source = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
      "deriveKey",
    ]);
    key = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: INFO },
      source,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    secret.fill(0);
  }
  const algorithm = (iv: Uint8Array<ArrayBuffer>, context: string) => ({
    name: "AES-GCM",
    iv,
    additionalData: new TextEncoder().encode(context),
  });
  return {
    async seal(plain, context) {
      const iv = random(12);
      const bytes = new TextEncoder().encode(plain);
      const data = await crypto.subtle.encrypt(
        algorithm(iv, context),
        key,
        bytes,
      );
      bytes.fill(0);
      return { iv: toBase64Url(iv), data: toBase64Url(new Uint8Array(data)) };
    },
    async open(sealed, context) {
      const plain = await crypto.subtle.decrypt(
        algorithm(fromBase64Url(sealed.iv), context),
        key,
        fromBase64Url(sealed.data),
      );
      const bytes = new Uint8Array(plain);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      bytes.fill(0);
      return text;
    },
  };
}

/** The 32 secret bytes of a PRF answer, copied, with the browser's copy erased. */
function secretOf(
  credential: PublicKeyCredential,
): Uint8Array<ArrayBuffer> | undefined {
  const first = credential.getClientExtensionResults().prf?.results?.first;
  if (!first) return undefined;
  const view = ArrayBuffer.isView(first)
    ? new Uint8Array(first.buffer, first.byteOffset, first.byteLength)
    : new Uint8Array(first);
  const secret = Uint8Array.from(view);
  view.fill(0);
  return secret.byteLength === 32 ? secret : undefined;
}

async function prompt(
  ask: () => Promise<Credential | null>,
): Promise<PublicKeyCredential> {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials)
    throw new UnlockError("unavailable");
  let answer: Credential | null;
  try {
    answer = await ask();
  } catch (cause) {
    const cancelled =
      cause instanceof DOMException &&
      (cause.name === "NotAllowedError" || cause.name === "AbortError");
    throw new UnlockError(cancelled ? "cancelled" : "unavailable", cause);
  }
  if (!answer) throw new UnlockError("cancelled");
  return answer as PublicKeyCredential;
}

async function assertKey(
  handle: UnlockHandle,
  signal: AbortSignal,
): Promise<UnlockKey> {
  const id = fromBase64Url(handle.id);
  const credential = await prompt(() =>
    navigator.credentials.get({
      signal,
      publicKey: {
        challenge: random(32),
        timeout: PROMPT_MS,
        userVerification: "required",
        allowCredentials: [{ type: "public-key", id }],
        extensions: { prf: { eval: { first: fromBase64Url(handle.salt) } } },
      },
    }),
  );
  const response = credential.response as AuthenticatorAssertionResponse;
  const flags = new Uint8Array(response.authenticatorData)[32] ?? 0;
  const secret = secretOf(credential);
  if (!secret) throw new UnlockError("unavailable");
  if ((flags & USER_VERIFIED) === 0) {
    secret.fill(0);
    throw new UnlockError("unavailable");
  }
  return keyFrom(secret);
}

async function createHandle(signal: AbortSignal): Promise<UnlockHandle> {
  const salt = random(32);
  const credential = await prompt(() =>
    navigator.credentials.create({
      signal,
      publicKey: {
        rp: { name: "Jig Relay" },
        user: {
          id: random(16),
          name: "Relay on this browser",
          displayName: "Relay on this browser",
        },
        challenge: random(32),
        timeout: PROMPT_MS,
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "required",
        },
        extensions: { prf: {} },
      },
    }),
  );
  if (credential.getClientExtensionResults().prf?.enabled !== true)
    throw new UnlockError("unavailable");
  return {
    id: toBase64Url(new Uint8Array(credential.rawId)),
    salt: toBase64Url(salt),
  };
}

/** The device's own unlock, through the browser's WebAuthn interface. */
export const deviceUnlock: LocalUnlock = {
  open: assertKey,
  async enroll(signal) {
    const handle = await createHandle(signal);
    // Two separate device answers must yield one key before it may protect
    // anything: a key that cannot be derived again would lose the credential.
    const sealing = await assertKey(handle, signal);
    const sample = toBase64Url(random(32));
    const sealed = await sealing.seal(sample, "trial");
    const key = await assertKey(handle, signal);
    try {
      if ((await key.open(sealed, "trial")) !== sample)
        throw new UnlockError("unavailable");
    } catch (cause) {
      throw new UnlockError("unavailable", cause);
    }
    return { handle, key };
  },
};
