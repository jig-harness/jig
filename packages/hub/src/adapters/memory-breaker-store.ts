// Scope: the in-memory circuit-breaker store, for the checks that run before the Hub's
// storage is open, for company sign-in's provider (oidc/transport.ts) and for tests. A
// running Hub keeps its sources' records in recovered-outbound.ts.
// A decision runs against the latest record with nothing between its read and its write,
// as the serialized writer of the real stores guarantees; each write takes the next
// revision.
import { type BreakerRecord, initialRecord } from "../core/breaker.ts";
import type { BreakerStore } from "../core/breaker-store.ts";
import { ok } from "../core/outcome.ts";

export function createMemoryBreakerStore(options: {
  readonly recoveryEpoch: number;
}): BreakerStore {
  const records = new Map<string, BreakerRecord>();
  const latest = (key: string): BreakerRecord =>
    records.get(key) ?? initialRecord(key, options.recoveryEpoch);
  return {
    read: (key) => Promise.resolve(ok(latest(key))),
    transact(key, decide) {
      const current = latest(key);
      const decision = decide(current);
      if (decision.next !== null)
        records.set(key, {
          ...decision.next,
          key,
          revision: current.revision + 1,
        });
      return Promise.resolve(ok(decision.answer));
    },
  };
}
