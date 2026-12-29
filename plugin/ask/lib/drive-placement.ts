import { rearmBinding } from "../../dispatch/lib/rearm-binding.ts";
import {
  commandLabel,
  DEFAULT_LABELS,
} from "../../shared/pr-labels/projection.ts";
import { driveHold } from "../../dispatch/lib/actions/drive-hold.ts";
import { foreignHold } from "../../dispatch/lib/shared-launches.ts";
import type { DrivenPr } from "../../dispatch/lib/types.ts";
import { ok } from "../../shared/outcome.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import type { AskContext } from "./station.ts";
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
import type {
  Ledger,
  LedgerSnapshot,
} from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { READY_FAILURE_CI_HOLD } from "../../skills/drive-pr/scripts/lib/status/probe-stop.ts";
import type { PullDoc } from "./forge.ts";
import { personWait, type WaitsOn } from "./answer.ts";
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

/** Surface the same standing refusal that keeps a converged drive off the dispatch plan. */
function staleConvergedRefusal(
  pr: DrivenPr,
  reads: { records: ReadRecord[]; claims: SharedClaim[] },
  ctx: AskContext,
): string | null {
  if (pr.evidence.exit !== DRIVE_EXIT.CONVERGED) return null;
  const own = driveHold(pr, reads.records);
  if (own.kind === "refused") return own.why;
  if (own.kind !== "none") return null;
  const shared = foreignHold(pr, ok(reads.claims), ctx.host ?? "");
  return shared.kind === "refused" ? shared.why : null;
}

/** An explicit request on this stale stop supersedes a refusal of an earlier launch. */
function staleConvergedRequest(
  pr: DrivenPr,
  reads: {
    pull: PullDoc;
    snapshot: LedgerSnapshot | null;
    rawComments: unknown[] | null;
  },
  ctx: AskContext,
): boolean {
  const comment = reads.snapshot?.canonical?.comment.id;
  const generation = pr.evidence.generation;
  if (
    pr.class !== "stale" ||
    pr.evidence.exit !== DRIVE_EXIT.CONVERGED ||
    comment === undefined ||
    typeof generation !== "number" ||
    reads.rawComments === null
  )
    return false;
  const label = commandLabel(
    { ...DEFAULT_LABELS, prefix: ctx.labelPrefix ?? DEFAULT_LABELS.prefix },
    "rearm",
  );
  return (
    reads.pull.labels.includes(label) &&
    rearmBinding(
      { repo: ctx.address.repo, number: pr.number },
      ctx.login,
      reads.rawComments,
      label,
      { comment, generation },
    ).rearm === true
  );
}

/** The wait for a stale converged drive whose rearm request or prior launch needs attention. */
export function staleConvergedWait(
  pr: DrivenPr,
  reads: {
    pull: PullDoc;
    snapshot: LedgerSnapshot | null;
    rawComments: unknown[] | null;
    records: ReadRecord[];
    claims: SharedClaim[];
  },
  ctx: AskContext,
): WaitsOn | null {
  if (staleConvergedRequest(pr, reads, ctx))
    return {
      waiting: "a rearm request is queued for this stale converged drive",
    };
  const refusal = staleConvergedRefusal(pr, reads, ctx);
  return refusal === null
    ? null
    : personWait(
        "re-arm",
        `${refusal}. Once the holder is clear, run jig send ${ctx.name} rearm`,
      );
}

/** A stall bound to its tree is re-driven only there, after its workspace is clear. */
export function staleReason(placed: {
  why: string;
  stale?: { tree?: unknown };
}): string {
  return placed.stale?.tree === undefined
    ? placed.why
    : `${placed.why}; the dispatcher refuses it, and a person recovers the work, where no open workspace on its host holds that tree`;
}
