// Scope: the sign-ins that are under way: what the Hub remembers between
// sending a browser to the company's provider and its return. It is kept in this
// process's memory only, so a restart ends every one of them. The state, the
// nonce and the cookie are kept as hashes, and the PKCE verifier is sealed with
// a key made from the cookie, so what is kept here completes no sign-in alone.
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  timingSafeEqual,
} from "node:crypto";
import { secretHash } from "./context.ts";

export const FLOW_LIFETIME_MS = 600_000;
/** Everyone's together. A sign-in that ends in time gives its place back. */
export const MAX_FLOWS = 1_000;
/** One browser's, for its tabs. The next one replaces the browser's oldest. */
export const MAX_FLOWS_PER_COOKIE = 5;

interface Flow {
  readonly cookieHash: string;
  readonly nonceHash: string;
  readonly sealedVerifier: Uint8Array;
  readonly returnTo: string;
  readonly startedAtMs: number;
}

export interface StartedFlow {
  readonly cookie: string;
  readonly state: string;
  readonly nonce: string;
  /** The verifier's SHA-256, as `S256` sends it. */
  readonly challenge: string;
}

export interface TakenFlow extends Pick<Flow, "nonceHash" | "returnTo"> {
  readonly codeVerifier: string;
}

const sealingKey = (cookie: string) =>
  new Uint8Array(hkdfSync("sha256", cookie, "", "jig-sign-in-verifier", 32));

const IV_BYTES = 12;
const TAG_BYTES = 16;

function seal(verifier: string, cookie: string, iv: Uint8Array): Uint8Array {
  const cipher = createCipheriv("aes-256-gcm", sealingKey(cookie), iv);
  const sealed = [cipher.update(verifier, "utf8"), cipher.final()];
  return Buffer.concat([iv, cipher.getAuthTag(), ...sealed]);
}

function unseal(sealed: Uint8Array, cookie: string): string {
  const bytes = Buffer.from(sealed);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    sealingKey(cookie),
    bytes.subarray(0, IV_BYTES),
    { authTagLength: TAG_BYTES },
  );
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([
    decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(),
  ]).toString("utf8");
}

const sameHash = (one: string, other: string) =>
  timingSafeEqual(Buffer.from(one, "hex"), Buffer.from(other, "hex"));

export function createSignInFlows({
  now,
  random,
}: {
  readonly now: () => number;
  readonly random: (size: number) => Buffer;
}) {
  /** By the hash of the state, in the order they started. */
  const flows = new Map<string, Flow>();
  const secret = () => random(32).toString("base64url");

  /** A clock set back ends a flow too: its age is not known any more. */
  function isOpen({ startedAtMs }: Flow): boolean {
    const age = now() - startedAtMs;
    return age >= 0 && age < FLOW_LIFETIME_MS;
  }

  function dropEnded() {
    for (const [key, flow] of flows) if (!isOpen(flow)) flows.delete(key);
  }

  const keysOf = (cookie: string) => {
    const cookieHash = secretHash(cookie);
    return [...flows].flatMap(([key, flow]) =>
      sameHash(flow.cookieHash, cookieHash) ? [key] : [],
    );
  };

  return {
    /** Begin a sign-in, or undefined when too many are open. A browser keeps the
     * cookie of a sign-in it has open; any other value it sends is ignored. */
    start(
      presented: string | undefined,
      returnTo: string,
    ): StartedFlow | undefined {
      dropEnded();
      const held = presented === undefined ? [] : keysOf(presented);
      const [oldest] = held;
      if (oldest !== undefined && held.length >= MAX_FLOWS_PER_COOKIE)
        flows.delete(oldest);
      if (flows.size >= MAX_FLOWS) return undefined;
      const cookie =
        presented !== undefined && held.length ? presented : secret();
      const [state, nonce, verifier] = [secret(), secret(), secret()];
      flows.set(secretHash(state), {
        cookieHash: secretHash(cookie),
        nonceHash: secretHash(nonce),
        sealedVerifier: seal(verifier, cookie, random(IV_BYTES)),
        returnTo,
        startedAtMs: now(),
      });
      const challenge = Buffer.from(secretHash(verifier), "hex");
      return {
        cookie,
        state,
        nonce,
        challenge: challenge.toString("base64url"),
      };
    },

    /** Give up a sign-in that never reached the provider. */
    drop: (state: string) => void flows.delete(secretHash(state)),

    /** Read the sign-in this browser started, and end it in the same step. */
    take(cookie: string, state: string): TakenFlow | undefined {
      dropEnded();
      const key = secretHash(state);
      const flow = flows.get(key);
      if (!flow || !sameHash(flow.cookieHash, secretHash(cookie)))
        return undefined;
      flows.delete(key);
      const { nonceHash, returnTo, sealedVerifier } = flow;
      const codeVerifier = unseal(sealedVerifier, cookie);
      return { nonceHash, returnTo, codeVerifier };
    },

    /** Whether the browser has another sign-in open. */
    holds(cookie: string): boolean {
      dropEnded();
      return keysOf(cookie).length > 0;
    },
  };
}
