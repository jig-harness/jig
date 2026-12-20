import { RequestRefusal } from "./refusal.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const REQUESTS_PER_MINUTE = 120;
const BYTES_PER_HOUR = 64 * 1024 * 1024;

interface Usage {
  readonly minute: number;
  readonly requests: number;
  readonly hour: number;
  readonly bytes: number;
}

/** Count one request of `size` bytes, or refuse it past a limit. */
export type IntakeQuota = (
  credentialId: string,
  size: number,
  now: number,
) => void;

/**
 * Bound what one integration credential may report. The hourly bytes also
 * bound how fast ordinary observations grow the database, since nothing
 * removes those yet. Usage starts again when the Hub restarts.
 */
export function createIntakeQuota(): IntakeQuota {
  const callers = new Map<string, Usage>();
  return function spend(credentialId, size, now) {
    const minute = Math.floor(now / MINUTE_MS);
    const hour = Math.floor(now / HOUR_MS);
    const prior = callers.get(credentialId);
    const requests = prior?.minute === minute ? prior.requests : 0;
    const bytes = (prior?.hour === hour ? prior.bytes : 0) + size;
    if (bytes > BYTES_PER_HOUR)
      throw new RequestRefusal("rate-limited", (hour + 1) * HOUR_MS - now);
    if (requests >= REQUESTS_PER_MINUTE)
      throw new RequestRefusal("rate-limited", (minute + 1) * MINUTE_MS - now);
    // Only enrolled credentials reach this map. Forget those idle for an hour.
    if (!prior)
      for (const [id, usage] of callers)
        if (usage.hour !== hour) callers.delete(id);
    callers.set(credentialId, { minute, requests: requests + 1, hour, bytes });
  };
}
