// Scope: connect enrolled private connectors to the started Hub: the handlers
// of the host listener, the grant behind each request, and what follows a
// stored report. The work partition hears of it, and a source this Hub can read
// itself is read again.
import type { HubClock } from "../core/clock.ts";
import { type ConnectorsConfig, snapshotKeyOf } from "./connectors-config.ts";
import { connectorGrants } from "../identity/connector-grant.ts";
import {
  type EnumeratedScan,
  faultKind,
  type IntakeDefect,
  notifyWork,
} from "../intake/index.ts";
import {
  bindingScope,
  type IntegrationIntakeGrant,
} from "../server/connector-grant.ts";
import { createIntakeQuota } from "../server/intake-quota.ts";
import { createInventoryIntakeHandlers } from "../server/inventory-intake.ts";
import { createSourceIntakeHandlers } from "../server/intake.ts";
import type { HubHandlers } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

export interface ConnectorIntakeOptions {
  readonly config: ConnectorsConfig;
  readonly storage: RecoveredHubStorage;
  readonly clock: HubClock;
  readonly onDefect: (defect: IntakeDefect) => void;
  /** The Hub's own readers, when it has any. */
  readonly sources:
    | {
        /** Read soon what a report left stale. */
        wake(): void;
        confirmMissing(scan: EnumeratedScan): void;
      }
    | undefined;
}

export interface ConnectorIntake {
  readonly handlers: NonNullable<HubHandlers["host"]>;
  /** Finish what an earlier stop left between a report and its notice. */
  start(): AsyncDisposable;
}

/** How long a notice that could not be finished waits for another try. */
const SWEEP_MS = 30_000;

/** The partitions one grant reports into. */
const grantPartitions = ({ sourceBindings }: IntegrationIntakeGrant) =>
  sourceBindings.flatMap((binding) =>
    (["tracker", "forge", "ci"] as const)
      .filter((family) => binding.factFamilies.includes(family))
      .flatMap((family) => bindingScope(binding, family)?.partition ?? []),
  );

export function connectConnectors(
  options: ConnectorIntakeOptions,
): ConnectorIntake {
  const { config, storage, clock, sources, onDefect } = options;
  const nowMs = clock.wallMs;
  const grants = connectorGrants(storage, config.repositories);
  const stopping = new AbortController();
  const { signal } = stopping;
  const notices = new Set<Promise<void>>();

  /** Tell the work partition, without holding up the reply to the report. */
  function notify(partition: string): void {
    if (signal.aborted) return;
    const notice = notifyWork(
      { storage, nowMs, onDefect },
      partition,
      signal,
    ).finally(() => notices.delete(notice));
    notices.add(notice);
  }

  async function sweepOnce(): Promise<void> {
    for (const partition of new Set(grants.active().flatMap(grantPartitions)))
      if (storage.partitionHead(partition))
        await notifyWork({ storage, nowMs, onDefect }, partition, signal);
  }

  async function sweep(): Promise<void> {
    while (!signal.aborted) {
      try {
        await sweepOnce();
      } catch (error) {
        onDefect({
          stage: "drain",
          partition: "work",
          cause: faultKind(error),
        });
      }
      await clock.sleep(SWEEP_MS, signal);
    }
  }

  const shared = {
    storage,
    readGrant: grants.read,
    quota: createIntakeQuota(),
    now: nowMs,
  };
  return {
    handlers: {
      ...createSourceIntakeHandlers({
        ...shared,
        onRecorded(partition) {
          notify(partition);
          sources?.wake();
        },
      }),
      ...createInventoryIntakeHandlers({
        ...shared,
        snapshotKey: snapshotKeyOf(config),
        onRemoved: notify,
        onEnumerated: (scan) => sources?.confirmMissing(scan),
      }),
    },
    start() {
      const sweeping = sweep();
      return {
        async [Symbol.asyncDispose]() {
          stopping.abort();
          await Promise.all([sweeping, ...notices]);
        },
      };
    },
  };
}
