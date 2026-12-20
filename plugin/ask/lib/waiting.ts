import { uniqueLogins } from "../../shared/forge-logins.ts";
/**
 * `jig ask --waiting`: every address that waits on a person, with the act
 * each waits for, across the repositories this machine dispatches. It reads
 * the newest tick's line, which the dispatcher keeps for its dashboard
 * (`dispatch/lib/line-store.ts`), so it makes no forge or tracker call and
 * is as fresh as that tick, whose time it prints. Where the newest read of a
 * repository was refused, the line holds what an earlier reading found, or
 * nothing of it, and the answer says so (`incomplete`): an empty list then
 * does not mean nothing waits. Where the newest tick had no credential for a
 * repository's tracker, the line keeps its tracker part from the last reading
 * that had one, and the answer names that reading and what was missing
 * (`trackerKept`).
 */
import { formatAddress, type Station } from "../../shared/address.ts";
import type {
  LineNeed,
  LineQueued,
  LineSettled,
  LineSnapshot,
  NeedCause,
} from "../../dispatch/lib/dashboard-contract.ts";
import { readLine } from "../../dispatch/lib/line-store.ts";
import { SETTLED_WINDOW_MS } from "../../dispatch/lib/need-leaves.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import {
  type KeptTrackerRepo,
  keptTrackerRepos,
  type RefusedRepo,
  refusedRepos,
} from "../../dispatch/lib/line-unread.ts";
import { ANSWER_VERSION, type PersonAct } from "./answer.ts";
import { actOfLineNeed, type NeedAct } from "../../shared/acts.ts";
import { questionGroupId } from "../../shared/question-group.ts";
import { HOST_NEED_REPO } from "../../dispatch/lib/preflight.ts";

/** The act that settles each cause the tick finds waiting on a person. */
const ACTS: Record<NeedCause, PersonAct> = {
  parked: "answer",
  "busy-holder": "inspect the holding worktree",
  "needs-person": "re-arm",
  "stopped-unknown": "re-arm",
  "followup-failed": "re-run the follow-up",
  "followup-stale": "re-run the follow-up",
  "release-owed": "answer",
  "double-claim": "choose the session that keeps the item",
  stalled: "look at the stalled pickup",
  "red-base": "fix the base branch, or acknowledge its commit",
  "nudge-unanswered": "answer the waiting session",
  "pickup-question":
    "settle the pickup's question, then return the item to the dispatch states",
  "pickup-ended": "pick the item up again or leave it",
  "assigner-cannot-write": "assign the item as someone who can write",
  "epic-plan": "re-run the epic's planner or remove its plan",
  "epic-acceptance-needed": "run the epic acceptance review",
  "epic-acceptance-ready": "authorize closing the accepted epic",
  "epic-acceptance-followups": "authorize settling the epic's follow-ups",
  "epic-acceptance-rejected": "decide how to address the rejected epic",
  "tracker-unreachable": "authorize the account's tracker credential",
  "account-sign-in": "sign in to the account again",
  "account-credential-command": "investigate the account's credential command",
  "account-startup": "investigate the account's startup failures",
  "account-credit": "add credit with the provider, then clear the park",
  "low-quota": "inspect the quota spending",
  "calls-failing": "inspect the failing caller",
  "probe-floor": "inspect the quota spending",
  "state-storage": "inspect Jig state storage",
  "dispatch-local-settings": "correct the host-local dispatch settings",
  "no-allowed-provider": "configure an allowed provider account",
  "shared-account-quota":
    "shift the outside consumer or add quota to the shared account",
};

export function personAct(cause: NeedCause): PersonAct {
  return ACTS[cause];
}

/** One address that waits on a person. */
export interface WaitingEntry {
  people: string[];
  /** A station address, or a target that has no station address: a host-wide need, or a repository's red-base pause. */
  address: string | null;
  target: string;
  act: PersonAct;
  /** What the person does about it, as the dashboard's card names it (`shared/acts.ts`). */
  needAct: NeedAct;
  /** When the cause began, as far as the records say. */
  since: string;
  /** The tick's reason, verbatim. */
  reason: string;
  url: string | null;
  title: string | null;
  /** Recorded stage and parked questions, verbatim; older parks use their recorded lines. */
  questions: string[];
  /** Why its notice has not reached a person this tick (held for room in the comment, lost, its destination unreachable); `null` otherwise. */
  notice: string | null;
  /** The question group the need is in (`shared/question-group.ts`): entries that share it are one card on the dashboard's Needs you, settled by one answer; `null` for a need that is always a card of its own. */
  questionGroup: string | null;
}

/** What `--waiting` answers. */
export interface WaitingAnswer {
  v: typeof ANSWER_VERSION;
  /** The tick the line is from; `null` when there is no line to read. */
  tick: { runId: string; finishedAt: string } | null;
  waiting: WaitingEntry[];
  /** Why there is no line, or why it does not read; `null` when it read. */
  unread: string | null;
  /** The repositories whose newest read was refused, so what waits on them is as of the reading named or unknown; empty when the line read every one, and when there is no line. */
  incomplete: RefusedRepo[];
  /** The repositories whose tracker the newest tick could not ask for want of a credential, so their item cards and the needs about items are as of the reading named, or none; empty when every tracker was asked, and when there is no line. */
  trackerKept: KeptTrackerRepo[];
}

/** The station a need is about. */
function stationOf(need: LineNeed): Station {
  if (need.cause === "release-owed") return "pickup";
  if (need.stage === "followup") return "followup";
  if (need.stage === "pickup" || need.stage === "epic-accept") return "pickup";
  if (need.stage === "steer") return need.item === null ? "drive" : "pickup";
  return "drive";
}

/** What every entry says of its need, beside its address and its questions. */
function shared(need: LineNeed): Omit<WaitingEntry, "address" | "questions"> {
  return {
    target: need.target,
    people: uniqueLogins(
      need.decisions.flatMap((d) => (d.person === undefined ? [] : [d.person])),
    ),
    act:
      need.heldSince == null
        ? personAct(need.cause)
        : "settle the launch that holds the drive",
    needAct: actOfLineNeed(need),
    since: need.since,
    reason: need.reason,
    url: need.url,
    title: need.title,
    notice: need.notified?.detail ?? null,
    questionGroup: questionGroupId(need),
  };
}

/** A need as an address, or the host target for a host-wide need. */
function entryOf(need: LineNeed): WaitingEntry | null {
  const host = need.repo === HOST_NEED_REPO;
  const questions = [
    ...(need.question ? [need.question] : []),
    ...need.decisions.map((d) =>
      !host && d.decision === undefined
        ? (d.question ?? d.lines.join("\n"))
        : d.lines.join("\n"),
    ),
  ].filter((q) => q.length > 0);
  // A red-base pause is a repository-level need: no pickup item carries it,
  // and the act that clears it names the base branch, not a station.
  if (host || need.cause === "red-base" || need.cause === "no-allowed-provider")
    return { address: null, ...shared(need), questions };
  const station = stationOf(need);
  const key =
    station === "pickup"
      ? need.item
      : need.pr === null
        ? null
        : String(need.pr);
  if (key === null) return null;
  return {
    address: formatAddress({ station, repo: need.repo, key }),
    ...shared(need),
    questions,
  };
}

function heldPickupEntry(entry: LineQueued): WaitingEntry | null {
  const { pickupHold, item } = entry;
  if (pickupHold === undefined || item === null) return null;
  return {
    address: formatAddress({ station: "pickup", repo: entry.repo, key: item }),
    target: entry.target,
    people: [pickupHold.by],
    act: "release the pickup hold",
    needAct: "Authorize",
    since: pickupHold.at,
    reason: entry.why,
    url: entry.url,
    title: entry.title,
    questions: [],
    notice: null,
    questionGroup: null,
  };
}

/** The newest tick's line under the dispatcher's state directory `root`, or why there is none to read. */
function newestLine(root: string | null): LineSnapshot | string {
  if (root === null)
    return "this machine dispatches nothing, so there is no line to read";
  const line = readLine(root);
  if (!line.ok) return line.failure.reason;
  return (
    line.value ??
    "no tick from the dispatch file has written a line yet, so there is no line to read"
  );
}

/** What waits on a person, from the newest tick's line under the dispatcher's state directory `root`. */
export function waitingAnswer(
  root: string | null,
  person?: string,
): WaitingAnswer {
  const found = newestLine(root);
  if (typeof found === "string")
    return {
      v: ANSWER_VERSION,
      tick: null,
      waiting: [],
      unread: found,
      incomplete: [],
      trackerKept: [],
    };
  return {
    v: ANSWER_VERSION,
    tick: { runId: found.runId, finishedAt: found.finishedAt },
    waiting: [...found.needs.map(entryOf), ...found.queue.map(heldPickupEntry)]
      .filter((e): e is WaitingEntry => e !== null)
      .filter(
        (e) =>
          person === undefined ||
          e.people.some((p) => p.toLowerCase() === person.toLowerCase()),
      ),
    unread: null,
    incomplete: refusedRepos(found),
    trackerKept: keptTrackerRepos(found),
  };
}

/** What `--settled` answers. */
export interface SettledAnswer {
  v: typeof ANSWER_VERSION;
  /** The tick the line is from; `null` when there is no line to read. */
  tick: { runId: string; finishedAt: string } | null;
  /** The needs that left the line in the last day and the answers that did not settle theirs, newest first. */
  settled: LineSettled[];
  /** Why there is no line, or why it does not read; `null` when it read. */
  unread: string | null;
}

/** What left the line recently, from the newest tick's line under the dispatcher's state directory `root`: no forge or tracker call. */
export function settledAnswer(
  root: string | null,
  person?: string,
): SettledAnswer {
  const found = newestLine(root);
  if (typeof found === "string")
    return { v: ANSWER_VERSION, tick: null, settled: [], unread: found };
  // The tick wrote the list windowed to its own clock: window it again to this one.
  const since = currentMs() - SETTLED_WINDOW_MS;
  return {
    v: ANSWER_VERSION,
    tick: { runId: found.runId, finishedAt: found.finishedAt },
    settled: (found.settled ?? []).filter(
      (e) =>
        parseMs(e.at) >= since &&
        (person === undefined ||
          (e.who ?? "")
            .split(", ")
            .some((p) => p.toLowerCase() === person.toLowerCase())),
    ),
    unread: null,
  };
}
