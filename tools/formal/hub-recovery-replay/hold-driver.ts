// Scope: the real hold store under the actions of the model of dependency
// recovery. Every action is one or more decisions of production code on
// recovered SQLite storage with its independent log. The replay builds this
// module again with a guard broken, so all production code it needs is imported
// from here.
import { strict as assert } from "node:assert";
import {
  TRACKER,
  uniqueRequestId,
  unreachableExhausted,
} from "../../../packages/hub/src/core/__tests__/harness.ts";
import type { ScriptedClock } from "../../../packages/hub/src/core/__tests__/scripted-clock.ts";
import {
  grantProbe,
  type ProbeClaim,
} from "../../../packages/hub/src/core/breaker.ts";
import { startDeadline } from "../../../packages/hub/src/core/clock.ts";
import {
  expireProbeLease,
  governedCall,
  settleOnBreaker,
} from "../../../packages/hub/src/core/governed-call.ts";
import {
  type ProcessOptions,
  registry,
  startOutbound,
} from "../../design/hub-storage-outbound-fixture.ts";

const OWNER = "hub";

/** A permit as its holder remembers it. */
export interface HeldLease {
  readonly claim: ProbeClaim;
  readonly expiresAtMs: number;
}

/** What the store shows of the one dependency. */
export interface StoredHold {
  readonly held: boolean;
  readonly lease: number;
  /** A permit that this coordinator granted and that has not run out. */
  readonly current: boolean;
  readonly fence: number;
  readonly recoveryEpoch: number;
}

/** One Hub process that owns the dependency. */
export async function startOwner(
  fixture: Parameters<typeof startOutbound>[0],
  clock: ScriptedClock,
  options: ProcessOptions = {},
) {
  const owner = await startOutbound(fixture, clock, options);
  const fence = owner.hub.fence.coordinatorFenceToken;
  const until = (atMs: number) =>
    clock.advance(Math.max(0, atMs - clock.wallMs()));

  async function stored() {
    const read = await owner.store.read(TRACKER);
    assert(read.ok, "the hold store is unavailable");
    return read.value;
  }

  return {
    /** An exhausted call to the dependency opens the hold. */
    async placeHold() {
      const ended = await governedCall(owner, {
        key: TRACKER,
        cost: 1,
        requestId: uniqueRequestId(),
        deadline: startDeadline(clock, { allowancesMs: [10_000] }),
        send: async () => unreachableExhausted,
      });
      assert(!ended.ok && ended.failure.code === "unreachable");
    },

    /** Grant the next permit. An earlier one runs out and is reopened first,
     * because the store never replaces a permit that is still live. */
    async grantLease(): Promise<HeldLease> {
      const before = await stored();
      if (before.probe) {
        await until(before.probe.expiresAtMs);
        const expired = await expireProbeLease(owner, TRACKER);
        assert(expired.ok && expired.value.reopened);
      }
      await until((await stored()).nextProbeAtMs ?? 0);
      const registration = registry.get(TRACKER);
      assert(registration);
      const granted = await owner.store.transact(TRACKER, (current) => {
        const grant = grantProbe(
          current,
          registration,
          { nowMs: clock.wallMs(), sample: clock.sample },
          { owner: OWNER, coordinatorFence: fence },
        );
        return { next: grant.record, answer: grant };
      });
      assert(granted.ok && granted.value.granted);
      const { record, claim } = granted.value;
      assert(record.probe);
      return { claim, expiresAtMs: record.probe.expiresAtMs };
    },

    expireLease: ({ expiresAtMs }: HeldLease) => until(expiresAtMs),

    /** A success arrives at this process with the identity of its permit. */
    async deliver({ claim }: HeldLease): Promise<boolean> {
      const settled = await settleOnBreaker(
        owner,
        {
          key: TRACKER,
          currentFence: () => (owner.hub.serving() ? fence : -1),
        },
        claim,
        { kind: "success" },
        true,
        startDeadline(clock, { allowancesMs: [1_000] }),
      );
      return settled.ok && settled.value.applied;
    },

    async observe(): Promise<StoredHold> {
      const { state, probe, probeGeneration, recoveryEpoch } = await stored();
      return {
        held: state !== "closed",
        lease: probeGeneration,
        current:
          probe !== null &&
          probe.coordinatorFence === fence &&
          clock.wallMs() < probe.expiresAtMs,
        fence,
        recoveryEpoch,
      };
    },

    [Symbol.dispose]: () => owner[Symbol.dispose](),
  };
}
