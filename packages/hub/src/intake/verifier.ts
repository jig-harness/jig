// Scope: the webhook listener's check that a source sent the bytes it received
// (OP-SRC-01, OP-SRC-02). It runs before any handler, on the exact body, and
// answers only yes or no: a refused request learns nothing about the reason.
import { createHmac, timingSafeEqual } from "node:crypto";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubAuth, WebhookSource } from "../server/types.ts";
import { decodeBody } from "../server/wire.ts";

/** How far a signed tracker timestamp may lie from the Hub clock, either way. */
export const DEFAULT_WEBHOOK_SKEW_MS = 300_000;

export interface WebhookVerifierOptions {
  /** Every secret a source may still sign with. A rotation lists the new and
   * the old one until the source has switched. A source without a secret, or
   * with an empty one, is refused. */
  readonly secrets: Readonly<Partial<Record<WebhookSource, readonly string[]>>>;
  readonly nowMs: () => number;
  readonly skewMs?: number;
}

interface Signature {
  readonly header: string;
  readonly form: RegExp;
  /** Whether the signed body must carry a recent `webhookTimestamp`. */
  readonly timed: boolean;
}

/** How each kind of source signs. A kind that is not here is always refused. */
const SIGNATURES: ReadonlyMap<string, Signature> = new Map([
  [
    "github",
    {
      header: "x-hub-signature-256",
      form: /^sha256=([0-9a-f]{64})$/,
      timed: false,
    },
  ],
  [
    "linear",
    { header: "linear-signature", form: /^([0-9a-f]{64})$/, timed: true },
  ],
]);

function signedWithAny(
  secrets: readonly string[],
  body: Uint8Array,
  signature: Uint8Array,
): boolean {
  let signed = false;
  // Every secret is compared, so the time taken never tells which one matched.
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    const expected = createHmac("sha256", secret).update(body).digest();
    signed = timingSafeEqual(expected, signature) || signed;
  }
  return signed;
}

/** The send time inside the signed bytes. An unsigned header never replaces it. */
function signedTimestamp(body: Uint8Array): unknown {
  try {
    return decodeBody(body).webhookTimestamp;
  } catch (error) {
    if (error instanceof RequestRefusal) return undefined;
    throw error;
  }
}

function fresh(sentAtMs: unknown, nowMs: number, skewMs: number): boolean {
  return (
    typeof sentAtMs === "number" &&
    Number.isSafeInteger(sentAtMs) &&
    Math.abs(nowMs - sentAtMs) <= skewMs
  );
}

/**
 * The `HubAuth.webhook` hook. GitHub sends no signed time, so its deliveries
 * are deduplicated by content; a tracker delivery must also carry a signed
 * `webhookTimestamp` inside the skew window.
 */
export function createWebhookVerifier(
  options: WebhookVerifierOptions,
): NonNullable<HubAuth["webhook"]> {
  const skewMs = options.skewMs ?? DEFAULT_WEBHOOK_SKEW_MS;
  return ({ source, headers, body }) => {
    const signature = SIGNATURES.get(source);
    if (signature === undefined) return false;
    const { header, form, timed } = signature;
    const hex = form.exec(headers.get(header) ?? "")?.[1];
    if (hex === undefined) return false;
    const secrets = options.secrets[source] ?? [];
    if (!signedWithAny(secrets, body, Buffer.from(hex, "hex"))) return false;
    return !timed || fresh(signedTimestamp(body), options.nowMs(), skewMs);
  };
}
