// Scope: the operator's controlled configuration of the circuit breaker
// (design/hub-resilience.md, "One permit per probe"). A key held in the
// `operator` state has no safe check, or a backoff floor that cannot be
// trusted. Controlled configuration declares a key's safe check and repairs its
// held record; it is validated whole before any of it takes effect, and the
// repair only makes the key due for that check's probe. Only the probe's
// current success closes the hold, through the ordinary half-open settlement.
import type { BreakerRecord, Moment } from "./breaker.ts";
import {
  type BreakerRegistry,
  createRegistry,
  MAX_REGISTERED_KEYS,
} from "./breaker-registry.ts";
import type { BreakerStore } from "./breaker-store.ts";
import type { Deadline, HubClock } from "./clock.ts";
import { transactKey } from "./governed-call.ts";
import { failed, ok, type Outcome } from "./outcome.ts";

/** One entry of controlled configuration for a registered key. */
interface OperatorEntry {
  readonly key: string;
  /** Declares the key's cheap, authenticated, read-only recovery check, or that none exists. */
  readonly safeCheck: boolean;
  /** Makes an `operator` hold of the key due for its safe check's probe now. */
  readonly repair: boolean;
}

export type OperatorConfigFailureCode =
  | "configuration-invalid"
  | "cancelled"
  | "deadline-passed"
  | "store-unavailable";

/** The registry the entries configure and the keys whose holds they repair. */
export interface OperatorConfiguration {
  readonly registry: BreakerRegistry;
  readonly repairs: readonly string[];
}

/** A configuration applied: the holds its repairs changed. */
export interface AppliedConfiguration extends OperatorConfiguration {
  readonly repaired: readonly string[];
}

/**
 * What a repair that failed part way leaves: the configured registry, the keys
 * already repaired and the key whose repair has an unknown outcome. Nothing
 * after that key was attempted.
 */
export interface PartialApplication extends Partial<AppliedConfiguration> {
  readonly unsettled?: string;
}

const ENTRY_FIELDS = ["key", "repair", "safeCheck"].join();

function isEntry(value: unknown): value is OperatorEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const entry = value as Record<string, unknown>;
  return (
    Object.keys(entry).sort().join() === ENTRY_FIELDS &&
    typeof entry.key === "string" &&
    typeof entry.safeCheck === "boolean" &&
    typeof entry.repair === "boolean"
  );
}

/**
 * Check every entry against the registry before any takes effect: a bounded list
 * of well-formed entries, each naming a registered key once, and a repair only for
 * a key whose safe check is declared, since nothing else may close its hold.
 * Returns the registry with the declared safe checks; one invalid entry refuses all.
 */
function configureRegistry(
  registry: BreakerRegistry,
  entries: readonly unknown[],
): Outcome<OperatorConfiguration, "configuration-invalid"> {
  if (entries.length > MAX_REGISTERED_KEYS)
    return failed("configuration-invalid");
  const byKey = new Map<string, OperatorEntry>();
  for (const entry of entries) {
    if (
      !isEntry(entry) ||
      registry.get(entry.key) === undefined ||
      byKey.has(entry.key) ||
      (entry.repair && !entry.safeCheck)
    )
      return failed("configuration-invalid");
    byKey.set(entry.key, entry);
  }
  const configured = createRegistry(
    registry.list().map((registration) => {
      const entry = byKey.get(registration.key);
      return entry
        ? { ...registration, safeCheck: entry.safeCheck }
        : registration;
    }),
  );
  if (!configured.ok) return failed("configuration-invalid");
  const repairs = [...byKey.values()]
    .filter((entry) => entry.repair)
    .map((entry) => entry.key);
  return ok({ registry: configured.value, repairs });
}

/**
 * Make an `operator` hold due for a probe of its validated safe check: it opens
 * with the probe due now, keeping its cause, hold age and generation. Null for any
 * other record, for a key without a safe check and when no generation is left.
 */
function repairHold(
  record: BreakerRecord,
  safeCheck: boolean,
  moment: Moment,
): BreakerRecord | null {
  if (
    record.state !== "operator" ||
    !safeCheck ||
    record.probeGeneration >= Number.MAX_SAFE_INTEGER
  )
    return null;
  return {
    ...record,
    state: "open",
    cause: record.cause ?? "unreachable",
    heldSinceAtMs: record.heldSinceAtMs ?? moment.nowMs,
    failures: Math.max(1, record.failures),
    nextProbeAtMs: moment.nowMs,
    probe: null,
  };
}

/**
 * Apply controlled configuration at a start: validate it whole, then repair each
 * named hold in its own serialized decision, bounded by the deadline (else each
 * key's probe lease). An invalid configuration writes no record. The caller runs
 * with the returned registry, so the repaired key's probe uses the declared safe
 * check. Each repair commits on its own, so a failure part way still carries the
 * configured registry and the keys already repaired; applying the same
 * configuration again repairs only the holds still in `operator`.
 */
export async function applyOperatorConfiguration(
  deps: {
    readonly clock: HubClock;
    readonly store: BreakerStore;
    readonly registry: BreakerRegistry;
  },
  entries: readonly unknown[],
  deadline?: Deadline,
): Promise<
  Outcome<AppliedConfiguration, OperatorConfigFailureCode, PartialApplication>
> {
  const configured = configureRegistry(deps.registry, entries);
  if (!configured.ok) return configured;
  const { registry } = configured.value;
  const repaired: string[] = [];
  for (const key of configured.value.repairs) {
    const decided = await transactKey(
      { clock: deps.clock, store: deps.store, registry },
      key,
      deadline,
      (current, registration) => {
        const moment = {
          nowMs: deps.clock.wallMs(),
          sample: () => deps.clock.sample(),
        };
        const next = repairHold(current, registration.safeCheck, moment);
        return { next, answer: next !== null };
      },
    );
    if (!decided.ok) {
      const code = decided.failure.code;
      return failed(
        code === "key-unregistered" ? "configuration-invalid" : code,
        { ...configured.value, repaired, unsettled: key },
      );
    }
    if (decided.value) repaired.push(key);
  }
  return ok({ ...configured.value, repaired });
}
