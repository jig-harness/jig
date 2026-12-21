// Scope: the circuit breaker and the outbound budget of one Hub process on real
// recovered storage, for the tests that restart, restore and kill that process.
import { strict as assert } from "node:assert";
import {
  createRecoveredBreakerStore,
  type RecoveredOutboundOptions,
  recoveredBlocks,
} from "../../packages/hub/src/adapters/recovered-outbound.ts";
import { createWindowBudget } from "../../packages/hub/src/adapters/window-budget.ts";
import {
  createHarness,
  TRACKER,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  createTimeTrust,
  type HubClock,
} from "../../packages/hub/src/core/clock.ts";
import type { GovernedDependencies } from "../../packages/hub/src/core/governed-call.ts";
import {
  type HubRecoveryOptions,
  type RecoveredHubStorage,
  recoverHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import type { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

export const PER_HOUR = 100;
/** A twentieth of the hour's requests. */
export const BLOCK = 5;

/** The two keys every process registers, one of them with a safe check. */
export const { registry } = createHarness();

type Fixture = Pick<ReturnType<typeof recoveryFixture>, "anchor" | "config">;

export interface ProcessOptions {
  readonly databasePath?: string;
  readonly reason?: HubRecoveryOptions["reason"];
  readonly log?: HubRecoveryOptions["log"];
  readonly perHour?: Readonly<Record<string, number>>;
  readonly onFault?: RecoveredOutboundOptions["onFault"];
}

/** Start one Hub process: fence the one before it and recover the storage. */
export async function startOutbound(
  { anchor, config }: Fixture,
  clock: HubClock,
  options: ProcessOptions = {},
) {
  const current = await anchor.readCoordinator(config.instance.instanceId);
  assert(current.ok);
  const recovered = await recoverHubStorage(
    { ...config, databasePath: options.databasePath ?? config.databasePath },
    {
      log: options.log ?? anchor,
      coordinator: anchor,
      expectedFence: current.value,
      reason: options.reason ?? "reconcile",
      now: clock.wallMs,
    },
  );
  if (!recovered.ok) assert.fail(recovered.code);
  return Object.assign(governedBy(recovered.value, clock, options), {
    hub: recovered.value,
    [Symbol.dispose]: () => recovered.value[Symbol.dispose](),
  });
}

/** The governed calls of one process over its recovered storage. */
export function governedBy(
  storage: RecoveredHubStorage,
  clock: HubClock,
  { perHour = { [TRACKER]: PER_HOUR }, onFault }: ProcessOptions = {},
): GovernedDependencies {
  const outbound = {
    storage,
    registry,
    clock,
    ...(onFault ? { onFault } : {}),
  };
  const trust = createTimeTrust(clock, {
    acceptedSkewMs: 1_000,
    settleMs: 30_000,
  });
  return {
    clock,
    trust,
    registry,
    store: createRecoveredBreakerStore(outbound),
    budget: createWindowBudget({
      clock,
      trust,
      perHour,
      grant: recoveredBlocks(outbound),
    }),
  };
}

/** The requests of the hour that the storage has granted for a key. */
export function grantedUnits(
  db: ReturnType<typeof recoveryFixture>["db"],
  key = TRACKER,
): number {
  return (
    db
      .query<{ units: number }, [string]>(
        `SELECT json_extract(body,'$.grantedUnits') AS units FROM event_record
          WHERE p='work' AND family='outbound-budget' AND entity=?
          ORDER BY revision DESC LIMIT 1`,
      )
      .get(key)?.units ?? 0
  );
}
