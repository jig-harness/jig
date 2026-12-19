// Scope: the projection of active circuit-breaker holds into the Health contract's
// `hubCircuitBreakers` (design/hub-protocol/fixtures/accepted/health-holds.json). It
// builds a fresh record from each hold's public scope, cause, age and recovery time,
// and from nothing else: never a destination, owner, fence, generation, key or reason.
import type { HubCircuitBreakers } from "@jig/protocol/contract";
import type { BreakerRecord } from "./breaker.ts";
import type { BreakerRegistry } from "./breaker-registry.ts";

/** The Health contract lists at most this many holds. */
const MAX_HOLDS = 64;

type Hold = HubCircuitBreakers["holds"][number];

function recoveryOf(record: BreakerRecord): Hold["recovery"] | null {
  switch (record.state) {
    case "open":
      return record.nextProbeAtMs === null
        ? null
        : { state: "open", nextProbeAtMs: record.nextProbeAtMs };
    case "half-open":
      return record.probe === null
        ? null
        : { state: "half-open", probeExpiresAtMs: record.probe.expiresAtMs };
    case "operator":
      return { state: "operator" };
    case "closed":
      return null;
  }
}

/**
 * The holds a caller may see (design/hub-protocol/catalog-identity-and-sources.md,
 * Health). `visible` names the scopes the caller's grant covers; holds outside it are
 * filtered out before anything is counted, so they change nothing in the answer. A
 * held record the registry does not know, more visible holds than the contract lists
 * or a hold that cannot be projected makes `complete` false.
 */
export function projectHolds(
  registry: BreakerRegistry,
  records: readonly BreakerRecord[],
  visible: (scopeId: string) => boolean,
): HubCircuitBreakers {
  let complete = true;
  const shown: Hold[] = [];
  for (const record of records) {
    if (record.state === "closed") continue;
    const registration = registry.get(record.key);
    // A held key the registry does not know is missing evidence.
    if (registration === undefined) {
      complete = false;
      continue;
    }
    // Filtered before status, order and overflow: a hidden hold leaves no trace.
    if (!visible(registration.scopeId)) continue;
    const recovery = recoveryOf(record);
    if (
      record.cause === null ||
      record.heldSinceAtMs === null ||
      recovery === null
    ) {
      complete = false;
      continue;
    }
    shown.push({
      scopeId: registration.scopeId,
      cause: record.cause,
      heldSinceAtMs: record.heldSinceAtMs,
      recovery,
    });
  }
  shown.sort(
    (a, b) =>
      a.heldSinceAtMs - b.heldSinceAtMs ||
      (a.scopeId < b.scopeId ? -1 : a.scopeId > b.scopeId ? 1 : 0),
  );
  if (shown.length > MAX_HOLDS) complete = false;
  return { complete, holds: shown.slice(0, MAX_HOLDS) };
}
