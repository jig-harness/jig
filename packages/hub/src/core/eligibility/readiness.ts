// Scope: pull-request merge-readiness projection ported from v0.442.5
// (`plugin/dispatch/lib/readiness.ts`, ADR-0029). Pure and deterministic.

export interface PrListingFacts {
  readonly number: number;
  readonly headSha?: string;
  readonly isDraft?: boolean;
  readonly mergeableState?:
    | "clean"
    | "dirty"
    | "blocked"
    | "behind"
    | "unknown";
  readonly unresolvedThreads?: number;
}

export interface PrDriveFacts {
  readonly state:
    | "unarmed"
    | "driven"
    | "refused"
    | "silent"
    | "unplaced"
    | "needs-person"
    | "stopped-unknown"
    | "parked"
    | "converged";
  readonly why?: string;
  readonly waitingParks?: readonly {
    readonly kind: string;
    readonly key: string;
  }[];
}

export interface PrBoardCard {
  readonly number: number;
  readonly place: "ready" | "stay" | "other";
  readonly lane: string;
  readonly says: string;
  readonly queuedBehind?: number;
}

export interface PrBoardRead {
  readonly ok: boolean;
  readonly reason?: string;
  readonly cards: readonly PrBoardCard[];
  readonly unread: readonly {
    readonly number: number;
    readonly reason: string;
  }[];
}

export interface KeptPrReadiness {
  readonly headSha: string;
  readonly atMs: number;
  readonly grantedHeadSha: string | null;
}

export interface PrReadinessInput {
  readonly pr: PrListingFacts;
  readonly drive?: PrDriveFacts;
  readonly board?: PrBoardRead;
  readonly kept: KeptPrReadiness | null;
  readonly launchingDrive?: boolean;
  readonly waitingNeed?: {
    readonly cause: string;
    readonly reason: string;
  } | null;
  readonly nowMs: number;
}

export interface PrReadinessVerdict {
  readonly verdict: "ready" | "not-ready" | "unknown";
  readonly why: string;
}

const PERSON_STATES: ReadonlySet<PrDriveFacts["state"]> = new Set([
  "needs-person",
  "stopped-unknown",
]);

function settledParkedDrive(
  drive: PrDriveFacts,
  pr: Pick<PrListingFacts, "unresolvedThreads">,
): { readonly met: boolean; readonly fact: string } {
  if (drive.waitingParks === undefined) {
    return { met: false, fact: "its parks did not read" };
  }
  const open = drive.waitingParks.filter(
    (park) => !(park.kind === "thread" && pr.unresolvedThreads === 0),
  );
  if (open.length > 0) {
    return {
      met: false,
      fact: `a park waits on a person (${open.map((p) => `${p.kind} ${p.key}`).join(", ")})`,
    };
  }
  return {
    met: true,
    fact: "every park of its drive is on a review thread now resolved",
  };
}

/** Whether no drive is live and no non-thread park waits on a person. */
export function isPrDriveSettled(
  drive: PrDriveFacts | undefined,
  pr: Pick<PrListingFacts, "unresolvedThreads">,
): { readonly met: boolean; readonly fact: string } {
  if (drive === undefined || drive.state === "unarmed") {
    return { met: true, fact: "no drive runs, and nothing waits on a person" };
  }
  if (drive.state === "driven" || drive.state === "refused") {
    return { met: false, fact: "a drive runs on it" };
  }
  if (drive.state === "silent") {
    return { met: false, fact: "its drive fell silent and may still run" };
  }
  if (drive.state === "unplaced") {
    return {
      met: false,
      fact: `its drive ledger did not read: ${drive.why ?? "unknown"}`,
    };
  }
  if (PERSON_STATES.has(drive.state)) {
    return {
      met: false,
      fact: `its drive stopped on something only a person settles: ${drive.why ?? drive.state}`,
    };
  }
  if (drive.state === "parked") return settledParkedDrive(drive, pr);
  return {
    met: true,
    fact: `no drive runs on it, and nothing waits on a person (${drive.state})`,
  };
}

function headMovedReason(
  pr: PrListingFacts,
  kept: KeptPrReadiness | null,
): string | null {
  const granted = kept?.grantedHeadSha ?? null;
  if (granted === null || pr.headSha === undefined || pr.headSha === granted) {
    return null;
  }
  return `its head moved (${granted.slice(0, 7)}, then ${pr.headSha.slice(0, 7)})`;
}

function listingWithdraws(
  pr: PrListingFacts,
  kept: KeptPrReadiness | null,
): string | null {
  if (pr.isDraft === true) return "it is a draft";
  if (pr.mergeableState === "dirty") return "it conflicts with its base";
  const threads = pr.unresolvedThreads ?? 0;
  if (threads > 0) return `${threads} review thread(s) are unresolved`;
  return headMovedReason(pr, kept);
}

function formatAgeMs(atMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - atMs) / 1_000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

function notRead(
  reason: string,
  kept: KeptPrReadiness | null,
  nowMs: number,
): PrReadinessVerdict {
  const last =
    kept === null
      ? "no earlier reading is kept"
      : `last reading was ${formatAgeMs(kept.atMs, nowMs)} old`;
  return { verdict: "unknown", why: `not read: ${reason}; ${last}` };
}

function boardCardVerdict(card: PrBoardCard): PrReadinessVerdict {
  if (card.place === "ready") {
    return { verdict: "ready", why: `${card.lane}: ${card.says}` };
  }
  if (card.queuedBehind !== undefined) {
    return { verdict: "ready", why: `update-next: ${card.says}` };
  }
  if (card.place === "stay") return { verdict: "unknown", why: card.says };
  return { verdict: "not-ready", why: card.says };
}

function nonBoardWithdrawal(input: PrReadinessInput): string | null {
  const listed = listingWithdraws(input.pr, input.kept);
  if (listed !== null) return listed;
  const settled = isPrDriveSettled(input.drive, input.pr);
  if (!settled.met) return settled.fact;
  if (input.launchingDrive === true) return "a drive is launching on it";
  if (input.waitingNeed != null) {
    return `a need waits on a person (${input.waitingNeed.cause}): ${input.waitingNeed.reason}`;
  }
  return null;
}

/** Evaluate a pull request's merge-readiness label verdict from facts alone. */
export function evaluatePrReadiness(
  input: PrReadinessInput,
): PrReadinessVerdict {
  const withdrawn = nonBoardWithdrawal(input);
  if (withdrawn !== null) return { verdict: "not-ready", why: withdrawn };
  const { pr, board, kept, nowMs } = input;
  if (board === undefined)
    return notRead("the board read did not run", kept, nowMs);
  if (!board.ok) {
    return notRead(
      board.reason ?? "the board read did not place it",
      kept,
      nowMs,
    );
  }
  const card = board.cards.find((c) => c.number === pr.number);
  if (card !== undefined) return boardCardVerdict(card);
  const unread = board.unread.find((u) => u.number === pr.number);
  if (unread !== undefined) return notRead(unread.reason, kept, nowMs);
  return notRead(
    "it was not a readiness candidate of the board read",
    kept,
    nowMs,
  );
}
