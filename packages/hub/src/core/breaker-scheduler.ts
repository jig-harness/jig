// Scope: bounded writes for probe expiry and recovery epochs. The decision
// runs against the latest breaker record under the store's writer.
import type { BreakerRegistry, KeyRegistration } from "./breaker-registry.ts";
import type { BreakerStore } from "./breaker-store.ts";
import {
  type BreakerRecord,
  type Moment,
  expireProbe,
  recoverRecord,
} from "./breaker.ts";
import { bounded } from "./bounded-wait.ts";
import { type Deadline, type HubClock, startDeadline } from "./clock.ts";
import { type Outcome, failed, ok } from "./outcome.ts";

function momentOf(clock: HubClock): Moment {
  return { nowMs: clock.wallMs(), sample: () => clock.sample() };
}

type SchedulerFailureCode =
  | "key-unregistered"
  | "cancelled"
  | "deadline-passed"
  | "store-unavailable";

interface KeyDependencies {
  readonly clock: HubClock;
  readonly registry: BreakerRegistry;
  readonly store: BreakerStore;
}

export async function transactBreakerKey<Answer>(
  deps: KeyDependencies,
  key: string,
  deadline: Deadline | undefined,
  decide: (
    current: BreakerRecord,
    registration: KeyRegistration,
  ) => { next: BreakerRecord | null; answer: Answer },
): Promise<Outcome<Answer, SchedulerFailureCode>> {
  const registration = deps.registry.get(key);
  if (registration === undefined) return failed("key-unregistered");
  const bound =
    deadline ??
    startDeadline(deps.clock, { allowancesMs: [registration.probeLeaseMs] });
  let dropped = false;
  const done = await bounded(deps.clock, bound, (signal) =>
    deps.store.transact(
      key,
      (current) => {
        const decision = decide(current, registration);
        // A store that ignored the abort may decide after the caller was told
        // the wait ended: that decision writes nothing.
        dropped = signal.aborted || bound.aborted() || bound.expired();
        return dropped ? { ...decision, next: null } : decision;
      },
      signal,
    ),
  );
  if (done.kind === "cancelled" || done.kind === "deadline")
    return failed(done.kind === "cancelled" ? "cancelled" : "deadline-passed");
  if (done.kind === "threw" || !done.value.ok)
    return failed("store-unavailable");
  if (dropped) return failed(bound.aborted() ? "cancelled" : "deadline-passed");
  return ok(done.value.value);
}

/** Reopen a key whose probe permit ran out (the scheduler's check on a timed wake). */
export async function expireProbeLease(
  deps: KeyDependencies,
  key: string,
  deadline?: Deadline,
): Promise<Outcome<{ reopened: boolean }, SchedulerFailureCode>> {
  return transactBreakerKey(deps, key, deadline, (current, registration) => {
    const next = expireProbe(current, registration, momentOf(deps.clock));
    return { next, answer: { reopened: next !== null } };
  });
}

/** Move a key to a new recovery epoch after a restart or restore. */
export async function recoverKey(
  deps: KeyDependencies,
  key: string,
  recoveryEpoch: number,
  deadline?: Deadline,
): Promise<Outcome<{ advanced: boolean }, SchedulerFailureCode>> {
  return transactBreakerKey(deps, key, deadline, (current, registration) => {
    const next = recoverRecord(
      current,
      registration,
      momentOf(deps.clock),
      recoveryEpoch,
    );
    return { next, answer: { advanced: next !== null } };
  });
}
