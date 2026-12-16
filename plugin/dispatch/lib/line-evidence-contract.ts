/**
 * The evidence the line carries beside its needs, its queue and its Ready
 * cards (`dashboard-contract.ts`): what the dashboard's Work, Merge and Inbox
 * views draw, so that none of them asks the forge or the tracker for a row.
 * Types only: the page's bundle, the hub's portable core and the dispatcher
 * read them alike.
 *
 * Two rules hold for every record here.
 *
 * - **A fact nobody observed is `null`**, and the record's `gaps` name it with
 *   why. It is never written as zero, an empty list or `false`, each of which
 *   says that somebody looked. A gap beside a value that is not `null` says
 *   what that value lacks: an earlier tick read it, or the list is not whole.
 * - **Every field the line gained is optional.** A line written before the
 *   field still reads, as one that does not say.
 */

/** One fact a record does not hold, or holds only from an earlier tick or in part, and why: what a reader shows in its place or beside it. The reason can repeat what a failed read said, so it is for the host's own viewers. */
export interface LineEvidenceGap {
  /** The field it explains, as the record names it (`newComments`, `areas`, …); `round` for a whole round nobody observed. */
  field: string;
  /** Why it is not known, or not known whole or as of this tick, in one sentence for a person. */
  reason: string;
}

/** An issue's priority as its tracker keeps it. `unset`: the issue was read and has none, which is not the same as not known (a `null` in its place). */
export interface LinePriority {
  value: "urgent" | "high" | "medium" | "low" | "unset";
  /** When a tick last read it from the tracker. */
  readAt: string;
}

/** A change area the work's files belong to, by its key in the repository's change-area catalog. */
export interface LineArea {
  key: string;
  /** Whether the catalog holds a change there to a review (`review`), or marks it `reviewRisk: high`. */
  highRisk: boolean;
}

/** The size of a pull request's diff, as the forge counts it. */
export interface LineDiff {
  files: number;
  additions: number;
  deletions: number;
}

/**
 * One counted round of a drive, as the drive's own round gate observed it
 * once (`round-records.ts`), or as far as the dispatcher's thread samples
 * say. `buildFailed` and `conflict` are independent: a round can have both.
 */
export interface LineRound {
  round: number;
  /** The head commit the round was counted on. */
  head: string | null;
  /** When the gate observed it. */
  at: string | null;
  /**
   * The review comments that were new at this round's gate: those on the
   * review threads open at the gate, within the drive's scope, whose comment
   * id is above every id an earlier round's gate saw. Round 1 counts every
   * comment on its open threads. A comment on a thread opened and resolved
   * between two gates is in no round's count.
   */
  newComments: number | null;
  /** The unresolved review threads the first time the round was observed. */
  unresolved: number | null;
  /** Whether a check or a commit status on the round's head was failing, a required one or not. */
  buildFailed: boolean | null;
  /** Whether the pull request conflicted with its base. */
  conflict: boolean | null;
  gaps: LineEvidenceGap[];
}

/**
 * What a piece of work was doing over a stretch of time:
 *
 * - `active`: a session of the line worked on it;
 * - `waiting`: it waited on a person, a slot, a hold or other work;
 * - `stalled`: the line itself called it stalled;
 * - `review`: it waited on a review;
 * - `ci`: it waited on its checks;
 * - `unknown`: no tick observed it, or none could say. Never read as a stall.
 */
export type WorkActivity =
  | "active"
  | "waiting"
  | "stalled"
  | "review"
  | "ci"
  | "unknown";

/** One stretch of a piece of work's time; `to` is `null` while it lasts. */
export interface WorkInterval {
  kind: WorkActivity;
  from: string;
  to: string | null;
}

/** One reviewer's latest review observed by the hub's world view. */
export interface LineWorldReview {
  author: string;
  state: string;
  commit: string | null;
}

/**
 * Live forge or tracker state overlaid onto a reported row from the hub's
 * webhook-fed world view (`world_targets` / `world_facts`), carrying only
 * public facts that obey the viewer's grant.
 */
export interface LineWorldState {
  /** When the hub observed the newest overlaid fact (UTC ISO-8601). */
  observedAt: string;
  /** When an authoritative read last confirmed the target; `null` while webhook-only. */
  confirmedAt: string | null;
  /** Live PR or issue state (`open`, `closed`, `merged`, or a tracker workflow state name). */
  state?: string;
  /** Tracker workflow state category (`started`, `completed`, `canceled`, `unstarted`, `backlog`, `triage`). */
  stateType?: string | null;
  /** Live head commit SHA for a pull request. */
  head?: string;
  /** Live draft status for a pull request. */
  draft?: boolean;
  /** Live mergeability (`true`, `false`, or `null` while computing). */
  mergeable?: boolean | null;
  /** Live forge merge state (`clean`, `dirty`, `blocked`, `behind`, …). */
  mergeStateStatus?: string | null;
  /** Live labels on a pull request or GitHub issue. */
  labels?: string[];
  /** Whether a person's hold label (`jig:hold`) is present. */
  held?: boolean;
  /** Failing check names on the live head. */
  failingChecks?: string[];
  /** Pending check names on the live head. */
  pendingChecks?: string[];
  /** Latest review states by reviewer login. */
  reviews?: LineWorldReview[];
  /** Current assignees (GitHub logins or Linear assignee names/ids). */
  assignees?: string[];
}

/**
 * One piece of work, keyed by its repository and its pull request, or its
 * item while no pull request is open for it.
 */
export interface LineWork {
  repo: string;
  pr: number | null;
  item: string | null;
  /** When a tick last observed it: every fact is as of then, unless it carries its own time or a gap says that an earlier tick read it. */
  observedAt: string;
  /** The item's priority; `null` when it is not known. */
  priority: LinePriority | null;
  /** The pull request's head commit. */
  head: string | null;
  /** The base commit the file facts were compared with; `null` when unknown, absent from an older line. */
  base?: string | null;
  /** The change areas its files belong to; `null` when they are not known, empty when its files belong to none. */
  areas: LineArea[] | null;
  diff: LineDiff | null;
  /** Its rounds, the oldest first: every round from the first one kept to the current one, an unobserved one as a whole gap. */
  rounds: LineRound[];
  /** How many older rounds the list's bound left out. */
  roundsOmitted: number;
  /** Its time since the line first saw it, the oldest first, without holes. */
  intervals: WorkInterval[];
  /** Whether the list's bound left older intervals out. */
  intervalsOmitted: boolean;
  gaps: LineEvidenceGap[];
  /** Live hub world state overlaid onto this work row when newer than the host report. */
  world?: LineWorldState;
  host?: string;
  hostName?: string;
}

/** A pickup a person's hold keeps waiting until a pull request merges, by the hold's own recorded condition. */
export interface LineMergeRelease {
  item: string;
  title: string;
  url: string | null;
}

/** Another ready pull request on the same repository and base that changes some of the same files: worth a recheck after the merge, and not known to conflict. */
export interface LineRecheck {
  pr: number;
  /** The files both change. */
  sharedFiles: number;
}

/**
 * What ranks a Ready card and what merging it does. Rank never says that a
 * pull request is ready: its place on the card does.
 */
export interface LineMergeEvidence {
  priority: LinePriority | null;
  /**
   * The pickups this merge releases: holds whose recorded condition is this
   * pull request's merge and which nothing has settled. A hold with no
   * condition waits for a person and is never listed, and the pull requests
   * serialized behind this one are `LineReady.unblocks`. Holds are kept on the
   * host that placed them, so the list is this host's: an empty one does not
   * say that another host holds nothing. A hold that waits for an item to
   * close is not listed either, though this merge may close that item.
   */
  releases: LineMergeRelease[] | null;
  /** Changed lines in files a high-risk area owns, each file counted once; `null` unless every changed file was read. */
  highRiskLines: number | null;
  /** Additions and deletions together. */
  changedLines: number | null;
  changedFiles: number | null;
  areas: LineArea[] | null;
  /** A gap beside the list names the Ready pull requests that could not be compared. */
  recheck: LineRecheck[] | null;
  /** The branch it merges into, and that branch's commit the forge compared it with. */
  base: { branch: string | null; head: string | null };
  /** The head commit all of this was read at. */
  head: string;
  /**
   * When a tick first placed it in Ready to merge at this head; `null` until
   * one has. A card that leaves Ready and returns at the same head keeps it, so
   * `LineReady.place`, not this, says whether it is ready now. The line before
   * carries it: a tick whose board did not place the pull request at all
   * leaves it nowhere, and the next placement starts it again.
   */
  readyAt: string | null;
  gaps: LineEvidenceGap[];
}

/** One link a question rests on: the pull request, the item, or the comment or thread it was asked on. */
export interface QuestionEvidence {
  kind: "pull-request" | "item" | "thread" | "comment";
  /** As a person names it: `PR #7`, an item's key, or a comment's author. */
  label: string;
  url: string;
}

/** An answer one person sent, before its station acted on it. Where several people gave the same answer, it is the one the station's record names first. */
export interface AnswerSent {
  /** The login that answered, as the system named in `authenticatedBy` established it; never a name a request claimed. */
  actor: string;
  /** `forge`: the author of a comment the forge gave the tick. `tracker`: the same on the tracker. `tailnet`: the login the private network's front vouched for. */
  authenticatedBy: "forge" | "tracker" | "tailnet";
  /** When the answer was given; `null` where its record keeps no time. Never when it was read or settled. */
  at: string | null;
  option: string | null;
  url: string | null;
}

/**
 * What the receiving station did with a sent answer. `acted`: it carried the
 * answer out. `held` and `refused`: it took it and did not, for the reason in
 * `detail`. `expired`: the question was framed again or withdrawn first, so
 * the answer no longer answers it.
 */
export interface AnswerReceipt {
  outcome: "acted" | "held" | "refused" | "expired";
  /** When the station settled it; `null` when its record keeps no time. */
  at: string | null;
  detail: string | null;
}

/**
 * One question's durable record: its identity and the two separate stages of
 * its answer. `sent` with no `receipt` is an answer whose station has left no
 * word on it that this host read; a reader never shows it as done. Both are
 * this question's own: where a need asks several, an answer to one says
 * nothing of another.
 */
export interface QuestionRecord {
  /** The same across ticks and across framings of the one occurrence, and on every host when the question records when it was parked; another occurrence has another (`question-record.ts`). */
  id: string;
  /** The digest of the framing on show, which names the options an answer chooses between; `null` for a question from before framings were digested. */
  version: string | null;
  /** The station that takes the answer, as `jig send` addresses it (`drive@owner/name#7`); `null` when no station takes one. */
  receiver: string | null;
  evidence: QuestionEvidence[];
  sent: AnswerSent | null;
  receipt: AnswerReceipt | null;
}

/** The question an act answers, as the server found it on its own line: beside a plan's and a send's answer, and in the act log. */
export type ActQuestion = Pick<QuestionRecord, "id" | "version" | "receiver">;

/** What an act says of the question it answers: the question; why the line that would name it did not read; or neither, for another act, an answer to several questions at once, and a question the line does not name. */
export interface ActAsked {
  question?: ActQuestion;
  questionUnread?: string;
}

/** The sessions a host runs and the account slots it has, as its own line counted them. */
export interface HostCapacity {
  busy: number | null;
  slots: number | null;
}

export type { LineHealth } from "../../shared/line-health.ts";
