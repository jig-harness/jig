import { withToolFailureRearm } from "../../dispatch/lib/drive-report-need.ts";
import type { ReadRecord } from "../../dispatch/lib/launches.ts";
import { settleNoCauseStops } from "../../dispatch/lib/no-cause-stops.ts";
import {
  classifyLedger,
  type PrFacts,
} from "../../dispatch/lib/sources/ledgers.ts";
import { currentMs } from "../../shared/time.ts";
import type { SharedClaim } from "../../shared/records/shared.ts";
import { stallThresholdMs } from "../../skills/drive-pr/scripts/lib/doctor.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { READY_FAILURE_CI_HOLD } from "../../skills/drive-pr/scripts/lib/status/probe-stop.ts";
import type { PullDoc } from "./forge.ts";
import { type ParkAnswers, parkReading } from "./park-reading.ts";

/** Place a ledger with the dispatcher's classifier and this repository's launch records. */
export function placeLedger(
  ledger: Ledger,
  reads: {
    pull: PullDoc;
    parks: ParkAnswers | null;
    records: ReadRecord[];
    claims: SharedClaim[];
  },
  base: PrFacts["base"],
) {
  const { pull, parks, records, claims } = reads;
  const now = currentMs();
  const classification = classifyLedger(
    ledger,
    now,
    stallThresholdMs(),
    parkReading(parks),
    {
      head: pull.head,
      mergeable: pull.mergeable,
      ...(base === undefined ? {} : { base }),
    },
  );
  const { driver } = ledger;
  const stop = withToolFailureRearm(
    {
      number: pull.number,
      url: pull.url,
      title: pull.title,
      head: pull.head,
      ...classification,
      evidence: {
        generation: ledger.generation,
        headSha: pull.head || null,
        exit: driver.exit ?? null,
        heartbeat: driver.heartbeat,
        started: driver.started ?? null,
        noCause:
          driver.state === "stopped" &&
          driver.exit === undefined &&
          driver.personStop === undefined,
        legacyNoCause: driver.recoveryVersion === undefined,
      },
    },
    records,
  );
  return (
    settleNoCauseStops(
      [stop],
      records,
      new Map([[pull.number, { ok: true, value: claims }]]),
      now,
    )[0] ?? stop
  );
}

/** The durable reason a guarded CI hold release failed while stopping. */
export function readyFailureCiHoldDetail(ledger: Ledger | null): string[] {
  const probe = ledger?.driver.probe;
  return probe?.state === READY_FAILURE_CI_HOLD ? [probe.reason] : [];
}
