import { observeLoopPass } from "../adapters/loop-stalls.ts";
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
  settleScan,
} from "../intake/index.ts";
import { createIntakeQuota } from "../server/intake-quota.ts";
import {
  type ConnectorEnumeration,
  createInventoryIntakeHandlers,
} from "../server/inventory-intake.ts";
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
/** How many sweeps pass until the Hub asks its sources again about the rows a
 * connector's scan missed: five minutes, a third of the life of a boundary. */
const SWEEPS_PER_RESUME = 10;

export function connectConnectors(
  options: ConnectorIntakeOptions,
): ConnectorIntake {
  const { config, storage, clock, sources, onDefect } = options;
  const nowMs = clock.wallMs;
  const stopping = new AbortController();
  const { signal } = stopping;
  const notices = new Set<Promise<void>>();

  const report = (partition: string, cause: string) =>
    onDefect({ stage: "drain", partition, cause });

  /** Settle what complete scans of a partition left, then tell the work
   * partition. */
  async function finish(partition: string): Promise<void> {
    try {
      for (const { settling, scanBoundaryId } of storage.openInventoryScans(
        partition,
        nowMs(),
      )) {
        if (settling === null) continue;
        const scan = { partition, scanBoundaryId };
        const refused = await settleScan(storage, scan, nowMs, signal);
        if (refused !== undefined) report(partition, refused);
      }
    } catch (error) {
      report(partition, faultKind(error));
    }
    await notifyWork({ storage, nowMs, onDefect }, partition, signal);
  }

  /** Finish a partition without holding up the reply to the report. */
  function notify(partition: string): void {
    if (signal.aborted) return;
    const notice = finish(partition).finally(() => notices.delete(notice));
    notices.add(notice);
  }

  /** Every source partition, whoever may report it now: a report outlives the
   * grant it came under. */
  async function eachPartition(run: (partition: string) => unknown) {
    try {
      for (const partition of storage.sourcePartitions()) {
        if (signal.aborted) return;
        await run(partition);
      }
    } catch (error) {
      report("work", faultKind(error));
    }
  }

  function onEnumerated(scan: ConnectorEnumeration): void {
    notify(scan.partition);
    if (!scan.attested) sources?.confirmMissing(scan);
  }

  /** Ask again about the rows that live scans of connectors missed. An earlier
   * process may have stopped, or a source may not have answered. */
  function resume(partition: string): void {
    for (const scan of storage.openInventoryScans(partition, nowMs()))
      if (scan.issuedTo !== null)
        sources?.confirmMissing({ ...scan, pages: scan.pagesReceived });
  }

  async function sweep(): Promise<void> {
    for (let sweeps = 0; !signal.aborted; sweeps += 1) {
      if (sweeps % SWEEPS_PER_RESUME === 0)
        await observeLoopPass("connector-resume", () => eachPartition(resume));
      await observeLoopPass("connector-finish", () => eachPartition(finish));
      await clock.sleep(SWEEP_MS, signal);
    }
  }

  const shared = {
    storage,
    readGrant: connectorGrants(storage, config.repositories),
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
        onEnumerated,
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
