// Scope: the bounded set of dependency keys one hub instance registers for its circuit
// breaker (design/hub-resilience.md, "One permit per probe"). Each key names one
// destination, quota owner and fixed operation family; its public `scopeId` is what
// the Health contract may show, never the destination.
import { type BackoffPolicy, policyIsValid } from "./backoff.ts";
import { type Outcome, failed, ok } from "./outcome.ts";

/** The most keys one instance registers; the Health contract lists at most this many holds. */
export const MAX_REGISTERED_KEYS = 64;

/** The protocol's `idToken`: letters, digits, dot, underscore and hyphen, 1 to 128 characters. */
const ID_TOKEN = /^[A-Za-z0-9._-]{1,128}$/;

export interface KeyRegistration {
  /** The key the breaker, the budget and the logs use. */
  readonly key: string;
  /** The public name a Health hold shows. Separate from the destination. */
  readonly scopeId: string;
  /** What the transport sends to. Never leaves the hub. */
  readonly destination: string;
  /** Whether a cheap, authenticated, read-only recovery check is registered. Without one a hold needs an operator. */
  readonly safeCheck: boolean;
  readonly backoff: BackoffPolicy;
  /** How long one probe's permit lasts, in milliseconds. */
  readonly probeLeaseMs: number;
}

export interface BreakerRegistry {
  get(key: string): KeyRegistration | undefined;
  list(): readonly KeyRegistration[];
}

/** Check and freeze a registration set: bounded, unique and well formed. */
export function createRegistry(
  entries: readonly KeyRegistration[],
): Outcome<BreakerRegistry, "registry-invalid"> {
  if (entries.length > MAX_REGISTERED_KEYS) return failed("registry-invalid");
  const byKey = new Map<string, KeyRegistration>();
  const scopes = new Set<string>();
  for (const entry of entries) {
    const valid =
      ID_TOKEN.test(entry.key) &&
      ID_TOKEN.test(entry.scopeId) &&
      entry.destination.length > 0 &&
      policyIsValid(entry.backoff) &&
      Number.isSafeInteger(entry.probeLeaseMs) &&
      entry.probeLeaseMs > 0;
    if (!valid || byKey.has(entry.key) || scopes.has(entry.scopeId))
      return failed("registry-invalid");
    byKey.set(entry.key, entry);
    scopes.add(entry.scopeId);
  }
  const list = [...byKey.values()];
  return ok({ get: (key) => byKey.get(key), list: () => list });
}
