// Scope: how the hourly requests of the Linear key are shared between the kinds
// of reads.
import type { SourcesConfig } from "./sources-config.ts";

export function linearShares(linear: SourcesConfig["linear"]) {
  const limit = linear?.callsPerHour ?? 0;
  if (limit < 3)
    return { limit, background: limit, delivery: 0, polling: 0, offers: 0 };
  const tenth = Math.max(1, Math.floor(limit / 10));
  const delivery = linear?.webhookSecretFiles.length ? tenth : 0;
  const offers = linear?.pickupLabel ? tenth : 0;
  const polling = Math.min(
    limit - delivery - offers - 1,
    Math.max(1, Math.floor(limit / 5)),
  );
  return {
    limit,
    background: limit - delivery - offers - polling,
    delivery,
    polling,
    offers,
  };
}
