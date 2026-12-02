/**
 * The readiness label (`jig:ready`): the one merge signal, granted from
 * facts read on a pull request's head whatever route finished it
 * (docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md).
 *
 * The tick grants it where the Ready predicate
 * (`skills/drive-pr/scripts/lib/merge-ready.ts`) places the pull request in
 * Ready to merge at the board read (`board.ts`), and where nothing the tick
 * knows apart from the forge withholds it: no drive runs on it or is
 * launched on it this tick, and no park, line need or steward need waits on
 * a person. A park on a review thread counts as settled once its thread is
 * resolved, the rule the park reading applies under a re-arm request; any
 * other park waits for a person's answer.
 *
 * It withdraws the label at the first tick at which a fact stops holding.
 * After a push only a read of the new head that places it in Ready to merge
 * keeps it. A pull request that merely falls behind its base keeps it: the
 * predicate places that one in Ready to merge too (update next, or Coming
 * behind the one in update next). When the board read
 * gives no answer (skipped for the forge's budget, failed, cut at the
 * tick's bound), nothing is granted, the label is withdrawn only on what the
 * listing itself shows (a moved head, a conflict, a draft, an unresolved
 * thread), and otherwise left as it is and reported as not read with the age
 * of the last reading.
 */
import type { BoardCard, BoardRead } from "./board.ts";
import { isNeed } from "./line.ts";
import type { Action, DrivenPr } from "./types.ts";
import { isoFromMs } from "../../shared/time.ts";
import { ageOf } from "./read-failures.ts";

/** What the listing the tick already holds says of one open pull request. */
export interface ListingFacts {
  number: number;
  headRefOid?: string;
  isDraft?: boolean;
  mergeable?: string;
  /** Counted on a complete page; absent when a page was left unread with none open on it. */
  unresolvedThreads?: number;
}

/** One pull request's readiness this tick: grant, withdraw, or leave as it is, and why. */
export interface ReadyReading {
  verdict: "ready" | "not-ready" | "unknown";
  why: string;
}

/** What the board read keeps of one pull request between ticks. */
export interface KeptReadiness {
  /** The head it last read, and when. */
  head: string;
  atMs: number;
  /** The head a read last placed it in Ready to merge at; `null` once a read places it anywhere else, or when none has. */
  granted: string | null;
}

/** A drive that runs: on this clone, or refused because another clone holds it. */
export function liveDrive(drive: DrivenPr | undefined): boolean {
  return drive?.class === "driven" || drive?.class === "refused";
}

/** The ledger classes that wait on a person whatever the forge says. */
const PERSONS: ReadonlySet<string> = new Set([
  "needs-person",
  "stopped-unknown",
]);

/**
 * Whether no drive runs on the pull request and no park waits on a person,
 * with the fact: what the facts route needs beside the forge. A pull request
 * with no ledger has nothing that waits.
 */
export function settledOf(
  drive: DrivenPr | undefined,
  pr: Pick<ListingFacts, "unresolvedThreads">,
): { met: boolean; fact: string } {
  if (drive === undefined || drive.class === "unarmed")
    return {
      met: true,
      fact: "it has no drive, and nothing waits on a person",
    };
  if (liveDrive(drive)) return { met: false, fact: "a drive runs on it" };
  if (drive.class === "silent")
    return { met: false, fact: "its drive fell silent, and may still run" };
  if (drive.class === "unplaced")
    return { met: false, fact: `its drive ledger does not read: ${drive.why}` };
  if (PERSONS.has(drive.class))
    return {
      met: false,
      fact: `its drive stopped on something only a person settles: ${drive.why}`,
    };
  if (drive.class === "parked") {
    if (drive.waiting === undefined)
      return { met: false, fact: "its parks did not read" };
    const open = drive.waiting.filter(
      (p) => !(p.kind === "thread" && pr.unresolvedThreads === 0),
    );
    if (open.length > 0)
      return {
        met: false,
        fact: `a park waits on a person (${open.map((p) => `${p.kind} ${p.key}`).join(", ")})`,
      };
    return {
      met: true,
      fact: "every park of its drive is on a review thread now resolved",
    };
  }
  return {
    met: true,
    fact: `no drive runs on it, and nothing waits on a person (${drive.class})`,
  };
}

/** Why the listing alone withdraws the label; `null` when it does not. */
function listingWithdraws(
  pr: ListingFacts,
  kept: KeptReadiness | null,
): string | null {
  if (pr.isDraft === true) return "it is a draft";
  if (pr.mergeable === "CONFLICTING") return "it conflicts with its base";
  if ((pr.unresolvedThreads ?? 0) > 0)
    return `${pr.unresolvedThreads} review thread(s) are unresolved`;
  return headMoved(pr.headRefOid, kept?.granted ?? null);
}

/** The head the label was granted at, not the last one read: a read at a new head whose checks still run leaves the head it granted at behind. */
function headMoved(
  head: string | undefined,
  granted: string | null,
): string | null {
  if (granted === null || head === undefined || head === granted) return null;
  return `its head moved (${granted.slice(0, 7)}, then ${head.slice(0, 7)})`;
}

/** The ledger classes the dispatcher re-drives or re-arms by itself, unless a person holds the pull request. */
const ACTED_ON: ReadonlySet<string> = new Set(["stale", "re-armable"]);

/**
 * Whether the board read reads the pull request for readiness: managed, not
 * a draft, not conflicting, every thread resolved on a complete page, its
 * head known, nothing of its drive that waits, and no drive the dispatcher
 * is about to start on it (a held pull request gets none).
 */
export function readinessCandidate(
  pr: ListingFacts,
  drive: DrivenPr | undefined,
  managed: boolean,
  held = false,
): boolean {
  return (
    managed &&
    (held || drive === undefined || !ACTED_ON.has(drive.class)) &&
    pr.headRefOid !== undefined &&
    pr.isDraft !== true &&
    pr.mergeable !== "CONFLICTING" &&
    pr.unresolvedThreads === 0 &&
    settledOf(drive, pr).met
  );
}

/** A label left as it is because its facts did not read, with the last reading's age. */
function notRead(
  reason: string,
  kept: KeptReadiness | null,
  nowMs: number,
): ReadyReading {
  const last =
    kept === null
      ? "no earlier reading is kept"
      : `the last reading, of ${isoFromMs(kept.atMs)} (${ageOf(kept.atMs, nowMs)} old)`;
  return { verdict: "unknown", why: `not read: ${reason}; ${last}` };
}

/** What one pull request's verdict reads. */
export interface ReadinessInput {
  pr: ListingFacts;
  drive: DrivenPr | undefined;
  board: BoardRead | undefined;
  /** The last reading the board read kept of it; `null` when none is kept. */
  kept: KeptReadiness | null;
  /** The actions this tick takes, the needs among them and the drives it launches; none a hold stood down. */
  actions: readonly Action[];
  nowMs: number;
}

/**
 * What the tick's own actions on the pull request withhold: a drive it
 * launches, or a need that waits on a person. The notification of a parked
 * ledger is left out: it repeats the parks `settledOf` already judged, and
 * the plan sends it whether or not they are settled.
 */
function actionWithholds(
  number: number,
  actions: readonly Action[],
  drive: DrivenPr | undefined,
): string | null {
  const target = `PR #${number}`;
  const mine = actions.filter(
    (a) =>
      a.target === target &&
      !(
        drive?.class === "parked" &&
        a.stage === "notify" &&
        a.cause === "parked"
      ),
  );
  if (mine.some((a) => a.stage === "rearm"))
    return "the dispatcher launches a drive on it";
  const need = mine.find(isNeed);
  return need === undefined
    ? null
    : `a need waits on a person (${need.cause}): ${need.reason}`;
}

/**
 * The card's verdict: Ready to merge grants, still being read leaves,
 * anything else withdraws. A card in Coming only because another one behind
 * its base is in update next is in Ready to merge by the predicate, and
 * keeps the label: it falls behind on every merge into the base.
 */
function cardVerdict(card: BoardCard): ReadyReading {
  if (card.place === "ready")
    return { verdict: "ready", why: `${card.lane}: ${card.says}` };
  if (card.queuedBehind !== undefined)
    return { verdict: "ready", why: `update-next: ${card.says}` };
  if (card.place === "stay") return { verdict: "unknown", why: card.says };
  return { verdict: "not-ready", why: card.says };
}

/** One pull request's readiness this tick (see the module comment). */
export function readinessOf(input: ReadinessInput): ReadyReading {
  const { pr, drive, board, kept, nowMs } = input;
  const listed = listingWithdraws(pr, kept);
  if (listed !== null) return { verdict: "not-ready", why: listed };
  const settled = settledOf(drive, pr);
  if (!settled.met) return { verdict: "not-ready", why: settled.fact };
  const acted = actionWithholds(pr.number, input.actions, drive);
  if (acted !== null) return { verdict: "not-ready", why: acted };
  if (board === undefined)
    return notRead("the board read did not run", kept, nowMs);
  if (!board.ok)
    return notRead(
      board.reason ?? "the board read did not place it",
      kept,
      nowMs,
    );
  const card = board.cards.find((c) => c.number === pr.number);
  if (card !== undefined) return cardVerdict(card);
  const unread = board.unread.find((u) => u.number === pr.number);
  if (unread !== undefined) return notRead(unread.reason, kept, nowMs);
  return notRead(
    "it was not a readiness candidate of the board read (its threads did not read on a complete page, or its head did not list)",
    kept,
    nowMs,
  );
}
