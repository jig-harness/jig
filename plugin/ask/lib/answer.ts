import type { NextOwner } from "../../dispatch/lib/next-owner.ts";
/**
 * What `jig ask` answers for an address, in the shape it prints as JSON
 * (`--json`, version `ANSWER_VERSION`): later versions add fields and never
 * rename one. A field only the machine that answered knows (an account, a
 * session, a path) sits under a `local` key, which an interface that passes
 * an answer on to another machine leaves out.
 */
import type { Station } from "../../shared/address.ts";
import type { NeedAct } from "../../shared/acts.ts";
import type {
  ReportCause,
  ReportWriter,
  SuggestedNext,
} from "../../shared/closing-report.ts";

/** The version `--json` prints as `v`. */
export const ANSWER_VERSION = 1;

/** Whether a process a holder names runs: judged on this machine, ended, or not knowable here. */
export type ProcessState = "alive" | "dead" | "unknown";

/** The launch that holds a station now. */
export interface Holder {
  /** What it runs: a launch's action (`rearm`, `takeover`, `pickup`, `followup`), or `drive` for a driver nobody dispatched. */
  stage: string;
  /** `this machine`, another host as its claims name it (a digest), or `unknown`. */
  host: string;
  /** The drive's driver generation, where a record names it. */
  generation: number | null;
  process: ProcessState;
  /** Why the process state is what it is, in words. */
  why: string;
  /** When its launch began, where its record or claim says. */
  since?: string;
  /** What only this machine's records name. */
  local?: {
    account?: string;
    session?: string;
    record?: string;
    workspace?: string;
  };
}

/** The acts a person settles a station with: a closed list, which README.md's `waitsOn` row lists in the same order. */
export const PERSON_ACTS = [
  "answer",
  "re-arm",
  "inspect the holding worktree",
  "release the CI hold",
  "merge",
  "approve",
  "request a review",
  "update the branch",
  "re-run a check",
  "mark it ready",
  "remove the label",
  "open the pull request",
  "re-run the follow-up",
  "choose the session that keeps the item",
  "look at the stalled pickup",
  "settle the pickup's question, then return the item to the dispatch states",
  "pick the item up again or leave it",
  "answer the waiting session",
  "assign the item as someone who can write",
  "re-run the epic's planner or remove its plan",
  "run the epic acceptance review",
  "authorize closing the accepted epic",
  "authorize settling the epic's follow-ups",
  "decide how to address the rejected epic",
  "authorize the account's tracker credential",
  "sign in to the account again",
  "investigate the account's startup failures",
  "investigate the account's credential command",
  "add credit with the provider, then clear the park",
  "inspect the quota spending",
  "inspect Jig state storage",
  "correct the host-local dispatch settings",
  "configure an allowed provider account",
  "inspect the failing caller",
  "settle the launch that holds the drive",
  "release the pickup hold",
  "fix the base branch, or acknowledge its commit",
  "shift the outside consumer or add quota to the shared account",
] as const;
export type PersonAct = (typeof PERSON_ACTS)[number];

/**
 * The act (`shared/acts.ts`) each of a person's acts is, which the dashboard
 * groups its cards by. An answer to a park is its class's act instead, which
 * only the park's record names (`personWait`'s `act`).
 */
const ACT_OF_PERSON: Record<PersonAct, NeedAct> = {
  answer: "Decide",
  "re-arm": "Investigate",
  "inspect the holding worktree": "Investigate",
  "release the CI hold": "Authorize",
  merge: "Merge",
  approve: "Authorize",
  "request a review": "Do",
  "update the branch": "Do",
  "re-run a check": "Do",
  "mark it ready": "Authorize",
  "remove the label": "Authorize",
  "open the pull request": "Do",
  "re-run the follow-up": "Investigate",
  "choose the session that keeps the item": "Investigate",
  "look at the stalled pickup": "Investigate",
  "settle the pickup's question, then return the item to the dispatch states":
    "Decide",
  "pick the item up again or leave it": "Decide",
  "answer the waiting session": "Reply",
  "assign the item as someone who can write": "Do",
  "re-run the epic's planner or remove its plan": "Do",
  "run the epic acceptance review": "Do",
  "authorize closing the accepted epic": "Authorize",
  "authorize settling the epic's follow-ups": "Authorize",
  "decide how to address the rejected epic": "Decide",
  "authorize the account's tracker credential": "Authorize",
  "sign in to the account again": "Do",
  "investigate the account's startup failures": "Investigate",
  "investigate the account's credential command": "Investigate",
  "add credit with the provider, then clear the park": "Do",
  "inspect the quota spending": "Investigate",
  "inspect Jig state storage": "Investigate",
  "correct the host-local dispatch settings": "Investigate",
  "configure an allowed provider account": "Do",
  "inspect the failing caller": "Investigate",
  "settle the launch that holds the drive": "Investigate",
  "release the pickup hold": "Authorize",
  "fix the base branch, or acknowledge its commit": "Investigate",
  "shift the outside consumer or add quota to the shared account": "Do",
};

/** What a station waits on: nothing, something that settles by itself, or a person's act. */
export type WaitsOn =
  | "none"
  | { waiting: string }
  | {
      person: PersonAct;
      /** What the person does, as the dispatch dashboard's card names it (`shared/acts.ts`). */
      needAct: NeedAct;
      why: string;
      people?: string[];
    };

/** A wait on a person's act, under the act a record names or else the person's act's own. */
export function personWait(
  person: PersonAct,
  why: string,
  more: { act?: NeedAct; people?: string[] } = {},
): WaitsOn {
  return {
    person,
    needAct: more.act ?? ACT_OF_PERSON[person],
    why,
    ...(more.people === undefined ? {} : { people: more.people }),
  };
}

/** The last launch of the station that ended. */
export interface Last {
  /** Its class from the outcome log's closed list, or as a launch claim's end reads. */
  class: string;
  at: string;
  reason: string;
  /** Where it was read: this machine's outcome log, or a launch claim's end on the forge. */
  from: "outcome log" | "launch claim";
  /** Null when the older record did not keep a handoff. */
  next: NextOwner | null;
  /** The stage that ran (`rearm`, `takeover`, `pickup`, `followup`), from the outcome log; absent from a launch claim's end. */
  stage?: string;
  /** What the run's closing report says, from the outcome log; absent from a launch claim's end, whose report stays on the host that ran it, and from a row written before reports were kept. */
  report?: LastReport;
}

/** A run's closing report as `last.report` carries it; `by: none` for a run that ended without one. */
export interface LastReport {
  by: ReportWriter;
  concluded?: string;
  suggested_next?: SuggestedNext;
  cause?: ReportCause;
  /** For a run that left no report: the path of its transcript's copy on the host, while there is one. */
  transcript?: string;
}

/** One record kind the answer consulted. */
export interface SourceRead {
  record: string;
  read: boolean;
  /** Why it was not read; what it found, where that matters. */
  detail?: string;
  /** Read from this machine's records only. */
  local?: true;
}

export interface Sources {
  records: SourceRead[];
  forgeCalls: number;
  trackerCalls: number;
}

/** The kinds of entry a thread holds. */
export type EntryKind =
  | "request"
  | "question"
  | "answer"
  | "launch"
  | "outcome";

/** One record of an address's correspondence. */
export interface ThreadEntry {
  at: string;
  kind: EntryKind;
  /** An address, a person as the forge or tracker login, or a host. */
  from: string;
  to: string;
  /** The record's own words, never rewritten. */
  text: string;
  record: { kind: string; url?: string; path?: string };
  /** Read only from this machine's records. */
  local?: true;
  /** For a label request that has come off: when. */
  until?: string;
  /** For a question or an answer to one: the parked item's key, which an `answer <key>:` line names. */
  key?: string;
  /** For a framed question: the decision digest its answer lines carry. */
  digest?: string;
  /** For a framed question: its options, each numbered as a card numbers it (`shared/decision-card.ts`). */
  options?: import("../../dispatch/lib/dashboard-contract.ts").LineOption[];
  /** For a structured answer: the option it chose. */
  choice?: NonNullable<
    import("../../shared/decision-card.ts").ShownAnswer["choice"]
  >;
  /** For a structured answer: the person's note beside it. */
  note?: string;
  /** For an answer in the person's own words. */
  free?: true;
  /** For an answer naming an earlier framing: the digest it named. */
  stale?: { digest: string };
}

export interface AskAnswer {
  v: typeof ANSWER_VERSION;
  address: string;
  station: Station;
  repo: string;
  key: string;
  /** The piece of work as the forge or tracker names it, where it was read. */
  title: string | null;
  url: string | null;
  holder: Holder | "none";
  state: string;
  /** The state in words: why it reads so. */
  stateDetail: string;
  waitsOn: WaitsOn;
  /** For a pickup the newest tick found waiting on overlap: the structured reason (relation, the work it waits on, a count, the text). */
  overlap?: import("../../dispatch/lib/dashboard-contract.ts").OverlapReason;
  /** For a pickup whose footprint the newest tick found unknown or from labels alone: its note. */
  footprint?: string;
  /** For a pull request: what the repository's delegated merge policy, in shadow mode, would have done with it at the newest tick, from this machine's records. `read` is false for a read the shadow failed, as against a verdict. */
  shadow?: Array<{ detail: string; read: boolean; local: true }>;
  last: Last | null;
  sources: Sources;
  thread?: ThreadEntry[];
  threadOmitted?: number;
}

/** How `ask` exits: answered (also when nobody holds it), the key names nothing, a usage error. */
export const ASK_EXIT = { ANSWERED: 0, NOTHING: 1, USAGE: 2 } as const;
