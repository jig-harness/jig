/**
 * A webhook's signature: an HMAC-SHA256 over the exact body bytes with a
 * secret the sender and the hub share, as GitHub and Linear both sign
 * ([design/control-plane.md § The world view: events first, reconciled](../../../design/control-plane.md#the-world-view-events-first-reconciled)).
 *
 * Through WebCrypto (`crypto.subtle`), which every platform the core runs
 * on has: its `verify` compares in constant time. Up to two secrets are
 * live while one replaces the other, and a body verifying against either
 * is signed.
 */

const encoder = new TextEncoder();

/** The bytes `hex` spells; null when it is not whole bytes of hex digits. */
function hexBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex))
    return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** `bytes` as lower-case hex. */
function hexOf(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function hmacKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

/** A copy of `body` over an `ArrayBuffer` of its own, as WebCrypto takes. */
function own(body: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(body);
}

/**
 * Whether `signature`, hex, is the HMAC-SHA256 of `body` under any of
 * `secrets`; false for no secret, or a signature that is not hex.
 */
export async function signedBy(
  secrets: readonly string[],
  body: Uint8Array,
  signature: string,
): Promise<boolean> {
  const given = hexBytes(signature.trim());
  if (given === null) return false;
  const bytes = own(body);
  for (const secret of secrets) {
    const key = await hmacKey(secret, "verify");
    if (await crypto.subtle.verify("HMAC", key, given, bytes)) return true;
  }
  return false;
}

/** The HMAC-SHA256 of `body` under `secret`, as lower-case hex. */
export async function signBody(
  secret: string,
  body: Uint8Array,
): Promise<string> {
  const key = await hmacKey(secret, "sign");
  return hexOf(await crypto.subtle.sign("HMAC", key, own(body)));
}

/** The SHA-256 of `body`, as lower-case hex. */
export async function bodyHash(body: Uint8Array): Promise<string> {
  return hexOf(await crypto.subtle.digest("SHA-256", own(body)));
}
