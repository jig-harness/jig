/**
 * What one tick reads, plans and reports. Every record is read fresh each
 * tick; nothing here is kept between ticks except what the receipt says.
 */
import type {
  Facet,
  FacetStoreKind,
  FacetStoreReport,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { NoticeFields } from "../../chat/channel.ts";
import type { SharedBudget, SharedOp } from "../../shared/records/shared.ts";
import type { TickOutcome } from "../../shared/records/followup-values.ts";
import type { FailureClass, QuotaHold } from "../../shared/outbound/failure.ts";
import type { BoardRead } from "./board.ts";
import type { SerialReport } from "./contention.ts";
import type { LabelConfig } from "./labels.ts";
import type { PickupClass } from "./pickup-types.ts";
export type { PickupClass } from "./pickup-types.ts";
import type { StandingAnswer } from "./routine-questions.ts";

/** The records a tick reads, by who owns them. */
export type RecordName = "tracker" | "forge" | "runtime";

/** The stages a tick can start, as the plan names them. */
export type Stage =
  | "pickup"
  | "rearm"
  | "followup"
  | "notify"
  | "steer"
  | "steward";

/** Evidence as the report prints it: field, value. */
export type Evidence = Record<string, string | number | boolean | null>;

/** What a repository's dispatch section says (`.config/jig.yaml`). */
export interface DispatchSection {
  /** The factory identity: whose assigned items are pickups; `null` = none. */
  identity: string | null;
  /** The canonical states that mean "ready to pick up". */
  states: string[];
  /** The command a follow-up runs; `null` = no follow-ups. As read from the file, the repository's own; the tick puts the default (`followupCommandOn`) in its place where the host runs the stage. */
  followupCommand: string | null;
  /** How long a claimed item may have no running session before it is reported stalled. */
  stalledAfterMs: number;
  /** Which of the identity's claimed items the stall watch reads as pickups: `claimed`, only those a launch record of this host or a claim marker took; `assigned`, every one. */
  stalledScope: StalledScope;
  /** Whether a stalled pickup whose tree holds its unshipped work is relaunched once in that tree to push and record it (`stalled_relaunch`): `finish-once`, or `never`. */
  stalledRelaunch: StalledRelaunch;
  redBaseFailures?: number;
  redBaseWindowMs?: number;
  redBaseResumeAt?: string;
  /** The re-drives per change the repository asks for (`dispatch.redrive`), before the host's `redrive_max` caps them; absent, one of each. */
  redrive?: import("./redrive-config.ts").RedriveCounts;
  /** What a pickup with no priority does (`missing_priority`): `hold`, absent included, keeps it off the line's starts until it has one; `start` starts it ranked after every low-priority item. */
  missingPriority?: MissingPriority;
  /** How long a dispatched session may wait before it is reported. */
  blockedAfterMs: number;
  /** A drive drifts when its unresolved threads at the latest recorded round are not below the count this many recorded rounds earlier. */
  driveRoundsFlat: number;
  /** The reviewer failures on a single head before the dispatcher escalates and waits for new review evidence. */
  reviewerFailures?: import("./reviewer-failure.ts").ReviewerFailurePolicy;
  /** How long a pickup may run before it has opened a pull request. */
  pickupWithinMs: number;
  /** The deadline a pickup's headless pass runs under (`pickup_deadline`), after which its wrapper stops it. */
  pickupDeadlineMs: number;
  /** How long a follow-up may run before it has ended, and how long one may wait on an arm still pending before it is a person's. */
  followupWithinMs: number;
  /** How old a follow-up claim with no done mark and no session joined to it may grow before the tick releases it, once (`followup_stale_after`). */
  followupStaleAfterMs: number;
  /** The routine question classes a follow-up may settle unattended (`followup_routine`); absent, every class. */
  followupRoutine?: string[];
  /** How long the notices workspace stays once read before the tick removes it; `0s` removes it at the first tick that finds it read. */
  noticesLingerMs: number;
  /** The branch of the workspace every notice goes to (`notices_branch`); `null` for the repository's notices workspace, which the tick opens and removes. */
  noticesBranch: string | null;
  /** How long a notice that still stands waits before it is sent again (`renotify_after`); `0` sends it once. */
  renotifyAfterMs: number;
  /** The dispatch labels (`dispatch.labels`): off by default. */
  labels: LabelConfig;
  /** The adoption rule (`dispatch.adopt`): off by default. */
  adopt: AdoptRule;
  /** Migration notice when the repository still declares the retired width. */
  retiredEpicWidth?: string;
  /** How the tick weighs a pickup's overlap with the work in flight (`dispatch.overlap`, `overlap-config.ts`); absent reads as the defaults (`overlapOf`). */
  overlap?: import("./overlap-config.ts").OverlapSettings;
  /** The providers the repository's code may be sent to (`dispatch.allowed_providers`, `provider-allow.ts`); `null` or absent when it names none, which admits its Claude and OpenAI subscription accounts only. */
  allowedProviders?: string[] | null;
  /** The ready pool (`dispatch.pool`): unassigned items in these states are pickups too; absent = no pool. */
  pool?: {
    states: import("../../skills/do-item/scripts/lib/tracker/port.ts").CanonicalState[];
    allowImplicitTodo?: true;
    query?: import("../../skills/do-item/scripts/lib/tracker/port.ts").PoolQuery;
  };
}

/** `dispatch.adopt`: which open pull requests with no drive ledger the tick drives as if labelled `drive`. */
export interface AdoptRule {
  /** Machine-only served logins, added after resolving the default author. */
  servedAuthors?: string[];
  enabled: boolean;
  /** The authors it adopts; `null` for the login the dispatcher reads the forge as. */
  authors: string[] | null;
  /** How recently a pull request must have been updated. */
  withinMs: number;
  /** The bots `pull_requests.trusted_automation` names, case folded: adopted, and driven while healthy too; absent for none. */
  trusted?: string[];
  /** Listed bots need a manual drive or rearm, even when named in `authors`. */
  excludeTrusted?: true;
}

/** One repository as the tick dispatches for it. */
export interface RepoTarget {
  /** The local checkout `--repo` named. */
  path: string;
  /** `owner/name` on the forge. */
  slug: string;
  defaultBranch: string;
  defaultHead?: string;
}

/** An item the factory identity claimed (in its in-progress state), watched for stalls and double claims. */
export interface ClaimedItem {
  key: string;
  title: string;
  /** Its link as the tracker listing gave it; absent where a reader gives none. */
  url?: string | null;
  state: string;
  /** The tracker's own issue type where the read took it, which selects the workflow whose `pr_open` the item moves to. */
  nativeType?: string | null;
  /** Read for a served person rather than `dispatch.identity`: a person starts their own work too, so only this machine's pickup record makes the claim dispatch's. */
  served?: true;
  /** Current tracker assignee for a served claim. */
  servedAssignee?: string;
  /** When the tracker last saw the item change; absent where the read has none. */
  updatedAt?: string;
  /** Under `stalledScope: claimed`, a trusted claim marker naming the identity is on the item (`found`), or whether one is could not be read (`unread`); absent when none is. */
  claimMarker?: "found" | "unread";
}

/** `dispatch.stalled_scope`'s values. */
export type StalledScope = "claimed" | "assigned";

/** `dispatch.missing_priority`'s values. */
export type MissingPriority = "hold" | "start";

/** A stalled pickup's relaunch: the launch record it finishes, the workspace that holds its tree, and the tree's head when the plan read it. */
export interface PickupRelaunch {
  record: string;
  /** The workspace as the runtime reported it, its checked-out branch included (`""` when none): the relaunch's launch record keeps it, and the first-drive handoff reads it. */
  workspace: { id: string; path: string; branch?: string };
  head: string;
  /** The host fault the pickup stopped on, when it did (`pickup-host-fault.ts`): the relaunch resumes it rather than only pushing it. */
  fault?: string;
  dependency?: string;
  /** The pickup's push was refused only because its wait for the host's test lock ran out (`pickup-lock-wait.ts`): the relaunch pushes and goes on, and waits for the host's validation capacity. */
  lockWait?: true;
  /** Resume a failed pickup under its own claim, even with no edits to finish. */
  failedPickup?: true;
}

/** `dispatch.stalled_relaunch`'s values. */
export type StalledRelaunch = "finish-once" | "never";

/** An item the tracker wants picked up, with the evidence for it. */
export interface WantedItem {
  key: string;
  title: string;
  url: string | null;
  state: string;
  assignee: string;
  /** Who assigned it; for an item from the ready pool, who made it ready. */
  assignedBy: string;
  /** Taken from the ready pool (`dispatch.pool`): unassigned, its claim assigns it. */
  pooled?: true;
  servedPerson?: string;
  ancestorEpic?: string;
  /** Factory-assigned epic whose authority an unassigned child inherits. */
  factoryAncestor?: string;
  /** Every epic above the item, outermost to nearest, then for a pulled blocker those of the item it is pulled forward for; the late hold check reads each. */
  ancestors?: string[];
  /** For a blocker pulled forward: the served item it blocks, which carries the authority. */
  blockingFor?: string;
  batchAllowed?: boolean;
  queueIssue?: import("../../skills/do-item/scripts/lib/tracker/port.ts").PoolIssue;
  queueRank?: { unblocks: number; epicOrder?: number };
  /** When the tracker last saw the item change; absent where the read has none. */
  updatedAt?: string;
}

/** How a drive ledger reads, per the design's ledger-to-class table; the state label projection reads it too. */
export type { LedgerClass } from "../../shared/pr-labels/projection.ts";
import type { LedgerClass } from "../../shared/pr-labels/projection.ts";

/** How a merged pull request whose follow-up needs nothing reads: done, or held by a run a person started. */
export type FollowupClass = "followup-done" | "followup-held";

/** A parked decision still waiting on its answer, as the drive framed it. */
export interface WaitingPark {
  digest?: string;
  /** When the item was parked (`ParkedItem.at`); absent on an older park. */
  parkedAt?: string;
  stale?: import("../../skills/drive-pr/scripts/lib/state/pass-handoff.ts").PendingAnswer[];
  /** The latest answers that disagree, which keep the item waiting. */
  disputed?: import("../../skills/drive-pr/scripts/lib/state/pass-handoff.ts").PendingAnswer[];
  /** Every person's latest answer to it, stale ones included; absent when it has none. */
  answers?: import("../../skills/drive-pr/scripts/lib/state/pass-handoff.ts").PendingAnswer[];
  decision?: import("../../shared/decisions/park.ts").ParkedDecision;
  /** The park's reason, which the driver turns into the report's question when it framed no decision. */
  reason?: string;
  person?: string;
  key: string;
  kind: "thread" | "finding";
  /** The framed decision, as the drive prints it (`framedDecisionLines`). */
  lines: string[];
}

/**
 * Why a drive's stop no longer settles its pull request: `cause` in words, for
 * the report and the outcome log; `change` names the state that made it so, for
 * which a re-drive is launched once: for a converged drive its head and whether
 * it conflicts, for a stop on a conflict (`conflictStop`: stopped `9`, or
 * parked on a pull request that conflicts) its head and its base branch's head.
 */
export interface StaleCause {
  cause: string;
  change: string;
  /**
   * The drive stopped `9`, stopped `1` while its pull request conflicts with
   * its base, or parked (`8`) on a pull request that conflicts: a re-drive
   * that leaves it so at this change is a person's to settle.
   */
  conflictStop?: true;
  /** Exit 12 recovery must settle the original tree, once per head. */
  uncleanTree?: true;
  /**
   * The drive stopped on a cause its own next step settles: a stall (`14`),
   * a spent CI-repair budget (`21`), a pass deadline with its restarts
   * spent (`15`), checks still failing on the infrastructure through their
   * re-runs (`23`, `ci-infra`), or a check-runs listing cut short (`25`,
   * `check-runs`), a status probe read failure (`1`, `probe-read`), or an
   * unanswered tool permission (`26`, `permission-required`). Re-driven
   * once per head commit, a `ci-infra` stop once per
   * stop after its backoff; a re-drive that leaves the same stop standing is
   * a person's. The forge's rate limit for the drive's credential spent past
   * what it waits (`24`, `forge-limit`) is re-driven from that reset.
   *
   */
  mechanicalStop?:
    | "stall"
    | "ci-repair"
    | "deadline"
    | "ci-infra"
    | "check-runs"
    | "probe-read"
    | "permission-required"
    | "forge-limit";
  /** When the re-drive may start: a `ci-infra` stop's backoff end (`infra-backoff.ts`), a `forge-limit` stop's reset (`forge-limit-redrive.ts`). */
  notBefore?: string;
  /**
   * The re-drive draws on the pull request's recovery budget, which the
   * re-arms of stops with no recorded cause share (`no-cause-stops.ts`): a
   * pass deadline, and a failure on a conflicting pull request.
   */
  recovery?: true;
  /**
   * For a stall, check-runs listing stop, permission stop or pass deadline that left work in
   * its tree: that tree, as the ledger names it
   * (`wt-<key>`), and whether it is on this host. The re-drive runs there,
   * never in a fresh tree, which would not carry the work.
   */
  tree?: { actor: string; here: boolean };
  /** Changes an earlier launch of the same record may have acted on before a replay moved `change` on, or, for a park on a conflict, the pair of heads it conflicts at; each counts as re-driven. */
  earlier?: string[];
  /** For a stall, a spent CI-repair budget or a stop on a conflict: the re-drives allowed at `change` (`redrive-config.ts`); absent, one. */
  redrives?: number;
}

/** What the repository clone's drive doctor (`drives.ts --doctor`) reads of a pull request's lock holder. */
export interface HolderReading {
  /** The doctor's verdict: `WEDGED`, `DEAD`, `HEALTHY`, `UNKNOWN`, … */
  verdict: string;
  reason: string;
  /** The lock's state: `live`, `stale`, `empty`, … */
  lock: string;
}

/** One open pull request whose comments hold a drive ledger. */
export interface DrivenPr {
  number: number;
  url: string;
  title: string;
  head: string;
  class: LedgerClass;
  /** Why the ledger reads as its class, in one sentence. */
  why: string;
  /** Set when the ledger records its driver running, whatever class it reads as (a silent ledger and a person's stop awaiting its end included): the driver may still run, and the drive has not stopped. */
  running?: true;
  evidence: Evidence;
  /** For a `parked` ledger: the decisions still unanswered. */
  waiting?: WaitingPark[];
  /** For a ledger that read: every park it holds and the receipts of those re-arms unparked (`park-events.ts`). */
  parks?: import("./park-events.ts").LedgerParks;
  /** For a `stale` ledger: what its stop does not settle. */
  stale?: StaleCause;
  /** A CI-repair re-drive that the ordinary allowance spent, kept only for the steward's separately guarded flake re-drive. */
  stewardRedrive?: StaleCause;
  /** Its labels, read only where the repository turns dispatch labels on. */
  labels?: string[];
  /** For an `unplaced` ledger: its comments or its ledger did not read, as against a state the forge leaves undecided. */
  readFailed?: true;
  /** For an `unplaced` ledger: the forge leaves its pull request's mergeability, head or base undecided, which a later tick reads again. */
  forgeUndecided?: true;
  /** For a `readFailed` ledger a failed call caused: that call's failure class, which decides whether the read is waited out. */
  failure?: ReadFailure;
  /** The pull request's head commit and its branch's head on the forge, read only where a failed re-arm is weighed (`failed-rearms.ts`). */
  heads?: RearmHeads;
  /** When the next launch of a drive whose launches keep ending the same way may start, an instant (`repeated-ends.ts`). */
  retryAfter?: string;
}

/** A pull request's head commit, as the forge reports it with the pull request, and its branch's head on the forge. */
export interface RearmHeads {
  pr: string;
  branch: string;
}

/** One pull request merged since the follow-up stage's start. */
export interface MergedPr {
  number: number;
  url: string;
  title: string;
  head: string;
  headOid?: string;
  mergeOid?: string;
  mergedAt: string;
  createdAt?: string;
  /** When it last changed, as the listing gives it: a new comment or an edit of one moves it. */
  updatedAt?: string;
  /** Its labels, read only where the repository turns dispatch labels on. */
  labels?: string[];
  /** Its description, read with its labels. */
  body?: string;
}

/** A follow-up marker comment on a merged pull request, as the tick reads it. */
export interface FollowupMarker {
  /** The comment's id: the lower id is the earlier comment. */
  id: number;
  login: string;
  createdAt: string;
  /** Written by the dispatcher's own login or by an owner, member or collaborator. */
  trusted: boolean;
  /**
   * `tick`: posted by a tick, naming its launch record, the host that made
   * it where it says (the dispatcher's digest), and the follow-up's answer
   * once that host wrote it; `manual`: posted by a follow-up a person ran,
   * carrying its own outcome; `unreadable`: a marker whose body this reader
   * cannot read.
   */
  run:
    | {
        kind: "tick";
        record: string;
        host?: string;
        /** Whether that host says it owns the repository. */
        owner?: boolean;
        outcome?: TickOutcome;
        releaseTags?: string[];
      }
    | { kind: "manual"; done: boolean }
    | { kind: "unreadable"; reason: string };
}

/** A merged pull request with its follow-up markers, or why they could not be read. */
export type MarkedPr = MergedPr & {
  /** Where they did not read: why, and the failed call's class where a call failed. */
  markers: FollowupMarker[] | { unreadable: string; failure?: ReadFailure };
};

/** A record the tick could not read, or a part of one it cannot place. */
export interface Unplaced {
  /** Credential-isolated tracker scope, for one outage notice across repositories. */
  scopeFailure?: string;
  /** Identity whose served queue could not confirm its claims. */
  servedClaimsUnread?: string;
  target: string;
  record: RecordName;
  reason: string;
  /** Set only for a notification channel's own fault, which says nothing about whether this repository's causes were observed. */
  channelFault?: true;
  /** For an item the tracker listing returned: its title and link, which the line and the outcome log show beside its key. */
  title?: string;
  url?: string | null;
  /**
   * Set for an item only a person can settle: assigned by someone who cannot
   * write, placed in no repository by its labels and no default, or an epic
   * whose execution plan holds children no rule will release
   * (`sources/epic-plan-needs.ts`).
   */
  cause?: "assigner-cannot-write" | "needs-repository-label" | "epic-plan";
  /** A person held this pickup on the dispatcher host. */
  pickupHold?: { by: string; at: string };
  /** Set when reading the record failed (a comment listing, an unreadable ledger), as against a state the record legitimately leaves unplaced. */
  readFailed?: true;
  /** For a `readFailed` entry a failed call caused: that call's failure class, which decides whether the read is waited out. */
  failure?: ReadFailure;
  /** Internal tracker namespace used to keep identical issue keys distinct across trackers. */
  source?: string;
}

/** What a notification is about. */
export type NotifyCause =
  | "double-claim"
  | "no-allowed-provider"
  | "red-base"
  | "busy-holder"
  | "stalled"
  | "waiting"
  | "parked"
  | "needs-person"
  | "stopped-unknown"
  | "followup-failed"
  | "followup-stale"
  | "release-owed"
  | "drifting"
  | "nudge-unanswered"
  | "pickup-question"
  | "pickup-ended"
  | "ready"
  | FailureCause;

/**
 * The causes of the failure ledger (`failures.ts`): an action that failed
 * `failures.notify_after` times in a row, a repository whose turn did, and
 * this host's ticks of one scope that exited 1 as often.
 */
export type FailureCause =
  | "action-failing"
  | "repository-failing"
  | "ticks-failing"
  | "host-failing";

/** A follow-up claim past `followup_stale_after` with no done mark and no session joined to it: the marker the tick releases, and whose claim it was. */
export interface StaleClaim {
  /** The marker's comment id. */
  marker: number;
  /** Who wrote the marker. */
  login: string;
  /** Whose run claimed it, in the report's words: `maintainer's /followup run`, `host <h>'s launch record <r>`. */
  claimant: string;
  /** When the marker was posted. */
  claimedAt: string;
}

/**
 * A notification's message: `key` names the facts its suppression record
 * is keyed by, and is carried in the text so a read of the target's comment
 * shows whether it arrived. Beside them it carries what a channel renders
 * in its own way (`chat/channel.ts`): the piece of work's address, its
 * links, the acts that settle it and its framed decisions, each where its
 * builder has it; the text is the fallback.
 */
export interface Notice extends NoticeFields {
  key: string;
  text: string;
}

/** One action the tick would take: the stage, its target and why. */
export interface Action {
  steward?: { id: number; facts: string; kind?: "redrive" };
  stage: Stage;
  /** `#12`, `ENG-4`, `PR #7`. */
  target: string;
  /** The record that wants it. */
  record: RecordName;
  reason: string;
  evidence: Evidence;
  /** For a drive: the ledger facts it acts on (generation, exit, heartbeat). */
  facts?: string;
  /** For a takeover: the launch record whose driver it replaces. */
  takeover?: string;
  /** For a takeover of a driver another host started: that host's launch claim, which names the launch. */
  takeoverClaim?: { id: number; host: string; record: string };
  /** For a takeover of a driver no launch started: what this clone's drive doctor read of its holder. */
  takeoverHolder?: HolderReading;
  /** For a takeover of a driver no launch started, whose run this host shows ended: what showed it. */
  takeoverGone?: string;
  /** For a re-drive: why the drive's stop no longer settles its pull request. */
  redrive?: StaleCause;
  /** For a pickup: the stalled pickup it relaunches in that pickup's own tree, at the tree's head (`pickup-relaunch.ts`), rather than a fresh pickup. */
  relaunch?: PickupRelaunch;
  /** For a notification: its cause. */
  cause?: NotifyCause;
  /** For a notification: the message, with the key that suppresses a repeat. */
  notice?: Notice;
  /** For a notification: the workspace path a launch record names, when the target joins no workspace by itself. */
  workspace?: string;
  /** For a notification about a stage this machine launched, whose ended row the outcome log already holds: no event row is written for it. */
  launched?: true;
  /** For a nudge: the launch record, the agent it goes to, and the waiting episode it answers. */
  nudge?: { record: string; agent: string; episode: string; account: string };
  /** For a need that stands in for a merged pull request's follow-up held back by a workspace's unreportable terminals: that follow-up, which `--apply` starts in the need's place once closing the pull request's idle run tabs there leaves its workspaces free (`followup-run-tabs.ts`). */
  heldLaunch?: Action;
  /** For a follow-up: the stale claim the tick releases, rather than a launch. */
  release?: StaleClaim;
  /** For a follow-up's routine run again: the earlier question and the classes whose standing answers its prompt gives. */
  standing?: StandingAnswer;
  /** For a need whose pass stopped for a person: the decision it framed with its result (`framed-result.ts`). */
  framed?: import("./framed-result.ts").FramedResult;
  /** For a need with a framed decision: the answers the tick read for it and its step on the one that counts (`station-answers.ts`). */
  answered?: import("./station-answers.ts").StationAnswered;
}

/** A notification the plan names, with its cause and message; `repeat` once it is sent again after `renotify_after`. */
export type NoticeCause = Action & {
  cause: NotifyCause;
  notice: Notice;
  repeat?: true;
};

/** What `--apply` did with one stale follow-up claim. */
export interface ReleaseOutcome {
  target: string;
  marker: number;
  claimant: string;
  /** `released`: the marker was deleted and the release recorded; `waits`: the fresh read changed, or the tick ran out of time; `refused`: the forge did not delete it. */
  outcome: "released" | "waits" | "refused";
  detail: string;
}

/**
 * A stalled pickup's item the tick moves to its `pr_open` state: an open
 * pull request from the branch of this host's launch of it links it
 * (`stalled-pr.ts`). The plan names the move; `--apply` on the host that
 * owns the repository makes it and says what it did.
 */
export interface PrOpenMove {
  /** The item's key. */
  target: string;
  /** The open pull request that links it. */
  pr: number;
  url: string;
  /** Its head branch: the branch the launch's workspace has checked out. */
  branch: string;
  /** The launch record whose workspace names the branch. */
  record: string;
  /** The tracker's state the item was read in, which the fresh read must find again. */
  from: string;
  /** The tracker's name for `pr_open`. */
  to: string;
  /** What `--apply` did: `moved` (the item moved, and its comment's fate is in `detail`), `waits` (the fresh read changed, or the tick ran out of time), `refused` (the tracker did not move it); absent in a plan nothing applied. */
  outcome?: "moved" | "waits" | "refused";
  detail?: string;
}

/** A branch holder or occupied workspace path that blocks an open. */
export interface BusyHolder {
  /** The checkout path is occupied and could not be verified for removal. */
  collision?: boolean;
  path: string;
  branch: string;
  reasons: string[];
}

/** A checkout the runtime does not list that held a launch's branch, detached at its commit by the open; its branch is kept, its unpushed commits first on a rescue branch of the clone where the host lets the open rescue them (`rescue`). */
export interface DetachedCheckout {
  path: string;
  branch: string;
  head: string;
  rescue?: { branch: string; clone: string };
}

/** What `--apply` did with one planned launch. */
export interface LaunchOutcome {
  target: string;
  action: "rearm" | "takeover" | "pickup" | "followup" | "steward";
  /**
   * `launched`: the runtime started the wrapper; `retried`: a pending
   * record's launch was called again under its own key; `lost`: no answer
   * in time, so the record holds its slot; `failed`: the runtime answered
   * that it started nothing; `waits`: no account admits it, or the fresh
   * read changed; `refused`: the identity check, the workspace or a record
   * stopped it before any launch; `reported`: the runtime cannot bind the
   * session to its account, so it is reported and never started.
   */
  outcome:
    | "launched"
    | "retried"
    | "lost"
    | "failed"
    | "waits"
    | "refused"
    | "reported";
  account: string | null;
  record: string | null;
  detail: string;
  /**
   * For a follow-up held back this tick: what it waits on. `lane-budget`:
   * the tick spent `followup_opens_per_tick`; `lane-cap`: the host runs
   * `followup_concurrency` follow-ups already; `accounts`: no admitted
   * account has a free slot; `tick-deadline`: the tick has no time left for
   * the next step; `admission`: another check refused or deferred the
   * follow-up, with the specific reason in `detail`.
   */
  waitsOn?: LaneWait;
  /** For a launch refused because a busy checkout the runtime does not list holds its branch: that checkout, which the tick notifies a person of. */
  holder?: BusyHolder;
  /** For a follow-up whose workspace open detached an idle checkout the runtime does not list: that checkout, left where it was, and the branch it gave up, kept. */
  detached?: DetachedCheckout;
}

/** What holds a follow-up back this tick; `detail` gives the specific reason. */
export type LaneWait =
  | "lane-budget"
  | "lane-cap"
  | "accounts"
  | "tick-deadline"
  | "admission";

/** What `--apply` did with one notification. */
export interface NotifyOutcome {
  target: string;
  cause: NotifyCause;
  key: string;
  /**
   * `sent`: the target's comment now carries it; `already`: the comment
   * carried it before this tick, so it was recorded as sent; `suppressed`: an
   * earlier tick sent it; `lost`: the runtime's answer did not show it
   * arrived; `waits`: no target could be reached this tick.
   */
  outcome: "sent" | "already" | "suppressed" | "lost" | "waits";
  /** The workspace it went to, or its place on another channel; `null` when none was reached. */
  workspace: string | null;
  detail: string;
  /** The notification channel, for a channel other than `orca-card` (`chat/channel.ts`). */
  channel?: string;
}

/** A notification channel that began sending on this host this tick, and how many standing causes it was recorded as knowing without sending them. */
export interface ChannelStart {
  channel: string;
  /** The causes that already stood across every repository of the tick; the first repository's report holds the entry, and later ones add to it. */
  causes: number;
}

/** What `--apply` did with the repository's notices workspace once its notifications were sent. */
export interface RetireOutcome {
  workspace: string;
  /**
   * `retired`: removed, its message read or every cause it carries gone;
   * `kept`: it still has a job (unread with a cause standing, read within
   * `dispatch.notices_linger`, or written this tick); `refused`: something
   * in it is not the dispatcher's, so it is left for a person; `lost`: the
   * removal's answer did not come back.
   */
  outcome: "retired" | "kept" | "refused" | "lost";
  detail: string;
}

/** What `--apply` did with one nudge (the `steer` stage). */
export interface SteerOutcome {
  target: string;
  record: string;
  /** The waiting episode it answers: the wall's observation time. */
  episode: string;
  /**
   * `sent`: the runtime's receipt shows the text was delivered;
   * `unknown`: a send was attempted and its answer is lost; `refused`: a
   * check before the send failed or could not be read, so nothing was
   * sent; `reported`: the runtime cannot steer, so the nudge is reported
   * and not sent.
   */
  outcome: "sent" | "unknown" | "refused" | "reported";
  detail: string;
}

/** A wanted stage the runtime reports already running. */
export interface Running {
  target: string;
  stage: Stage;
  reason: string;
  evidence: Evidence;
  /** Set when it runs past its expectation and a waiting notification stands, so it is reported rather than notified. */
  drifting?: true;
}

/**
 * How a read failed when a call to an outside system failed it: the call's
 * failure class (`shared/outbound/failure.ts`) and, for `rate-limited`, when
 * the system lets the credential send again and, when a credential's quota
 * stopped the call (`TrackerRateLimited`), whose quota it is and whether only the
 * dispatcher's share of it is spent.
 */
export interface ReadFailure {
  class: FailureClass;
  /** Opaque quota owner or credential key, when known. */
  account?: string;
  until?: string;
  quota?: QuotaHold;
  /** The read was one item's whose absence is an answer (a parked drive's review thread the credential cannot see), `not-found` only: it fails neither the turn nor the tick (`absence.ts`). */
  absence?: true;
  /** The process had no credential for the system at all: the tick names it once (`no-credential.ts`) rather than as this read's failure. */
  noCredential?: true;
}

/** Where opening a repository for its tick stopped: looking up which repository the path is, reading its dispatch section, or the tick's time ran out first. */
export type RefusedStep = "lookup" | "configuration" | "time";

/** How one record read for one repository. */
export interface RecordRead {
  record: RecordName;
  source: string;
  ok: boolean;
  detail: string;
  /** A record that did not read because a call failed: that call's failure class. */
  failure?: ReadFailure;
  /** The tracker's record only: where each issue facet is kept, and the assigned items lacking one. */
  facets?: FacetRecord;
  /** A verdict of a delegated merge policy in shadow mode: what it would have done, nothing it did. */
  shadow?: true;
  /** A delegated merge stage's record about one pull request: its number. */
  pr?: number;
}

/** One issue facet's store as the tick's tracker record shows it. */
export interface FacetStoreLine {
  facet: Facet;
  /** `null`: the repository has no such facet, or it is in conflict. */
  store: FacetStoreKind | null;
  why: FacetStoreReport["why"];
  /** Detection answered from the machine-local cache. */
  cached?: true;
  /** One line: why the store, its detection or its taxonomy fails. */
  error?: string;
}

/**
 * The issue facets in the tick's tracker record: each facet's store and why,
 * or why the tracker did not say (`failed`, one line), and the assigned
 * items that lack a facet the repository keeps, by key and facet only.
 */
export interface FacetRecord {
  stores?: FacetStoreLine[];
  failed?: string;
  gaps?: Array<{ key: string; missing: Facet[] }>;
}

/** One repository's part of a tick's report. */
/**
 * The phases of one repository's turn, in their order (`tick-repo.ts`):
 * opening it, reading the tracker, the forge and every host's launch claims,
 * joining the runtime's sessions, Control's reads (`observe`), the plan, the
 * outcome log, the act phase of `--apply`, the label projection and the
 * shared records' report.
 */
export type RepoPhase =
  | "open"
  | "tracker"
  | "forge"
  | "claims"
  | "runtime"
  | "observe"
  | "board"
  | "plan"
  | "log"
  | "apply"
  | "labels"
  | "shared";

/**
 * The stages of a repository's `--apply`, each its own defect boundary:
 * its launch stages, its nudges, its notifications, and the close that
 * projects its labels and reports its shared records.
 */
export type ApplyStage =
  | "merge"
  | "steward"
  | "rearm"
  | "pickup"
  | "followup"
  | "steer"
  | "notify"
  | "close";

/**
 * A defect: something no code expected threw (a bug, or a write the platform
 * refused where nothing turns the refusal into a value), caught once at the
 * boundary around the work it stopped
 * ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md)).
 */
export interface Defect {
  /** For code and tests: always `defect`, so a reader tells it from a refusal without parsing the reason. */
  code: "defect";
  /** The phase it was thrown in. */
  phase: string;
  /** The stage of a repository's `--apply` it was thrown in, for a defect that stage's boundary caught. */
  stage?: ApplyStage;
  /** For a person: what was thrown, in which phase, and the error's first line. Its stack goes to the tick's error output, never here. */
  reason: string;
}

/** An account a preflight check held a repository's tracker stages back on, with the check's answer. */
export interface PreflightHold {
  probe: "tracker";
  account: string;
  /** The check's answer, verbatim. */
  reason: string;
  /** The stages it held back, in the order it first held each. */
  stages: Stage[];
}

/** What `--apply` had the session runtime end of what an ended run left, its wrapper gone before closing its tab (`endRun`, `end-runs.ts`). */
export interface EndRunOutcome {
  /** The launch record's id. */
  record: string;
  /** What the run was for: `PR #7`, an item's key, the steward. */
  target: string;
  /** `ended`: nothing of the run is left open; `left`: something stays, `jig gc`'s to collect. */
  outcome: "ended" | "left";
  detail: string;
}

export interface RepoReport {
  /** Why ordinary pickups and relaunches are held at this repository. */
  redBase?: string;
  /** Why the rest of its act was left to another tick: one that took it, or launched for it, while this tick's launch ran outside the act lock (`act-yield.ts`). */
  left?: string;
  /** The steward on this tick: what it did, and for a pass the judgment backlog or a person's request started or did not start, why (`trigger`). */
  steward?: {
    status: string;
    hash?: string;
    records?: number;
    trigger?: "empty" | "judged" | "budget" | "held" | "started";
    /** Who requested the pass this tick acted on (`jig send steward@… start`); absent for a pass the backlog alone started. */
    requestedBy?: string;
  };
  path: string;
  slug: string | null;
  /** Set when the repository could not be dispatched at all, or a defect stopped its turn. */
  refused: string | null;
  /** A refusal a failed call to the forge caused: that call's failure class. */
  refusedBy?: ReadFailure;
  /** A refusal that stopped opening the repository: the step it stopped at. */
  refusedStep?: RefusedStep;
  /** The defect that stopped the repository's turn; what its earlier phases did stays on the report. */
  defect?: Defect;
  /** The defects a stage of `--apply` caught, each of which stopped its own stage only; absent when there were none. */
  stageDefects?: Defect[];
  /** Set once the plan built the repository's needs and queue from what the turn read (`planObserved`); a defect before then leaves them partial. */
  planned?: true;
  /** Milliseconds each phase of the repository's turn took; absent from a receipt written before phases were timed. */
  phasesMs?: Partial<Record<RepoPhase, number>>;
  section: DispatchSection | null;
  followupSince: string | null;
  records: RecordRead[];
  actions: Action[];
  running: Running[];
  unplaced: Unplaced[];
  /** Targets whose actions a hold label or `only_labeled` withheld this tick: their notice records stand. */
  withheld?: string[];
  /** Under `only_labeled`: the pull requests read and found labelled; a notice record for any other pull request stands. */
  inScope?: number[];
  /** What `--apply` launched, retried or held back; empty without it. */
  launches: LaunchOutcome[];
  /** The accounts a preflight check held this repository's tracker stages back on this tick (`preflight.ts`); absent when it held none. */
  preflight?: PreflightHold[];
  /** What `--apply` notified, where the machine file enables `notify`; empty otherwise. */
  notifications: NotifyOutcome[];
  /** The notification channels that began sending on this host this tick, told once: on the first repository the channel was started at. Absent when none began. */
  channelStarts?: ChannelStart[];
  /** What `--apply` did with the repository's notices workspace, where the machine file enables `notify` and one is open. */
  noticesWorkspace?: RetireOutcome;
  /** What `--apply` had the session runtime end of what ended runs left; absent when none left anything. */
  endedRuns?: EndRunOutcome[];
  /** What `--apply` nudged, where the machine file enables `steer`; empty otherwise. */
  steers?: SteerOutcome[];
  /** What `--apply` did with the stale follow-up claims it released, where the machine file enables `followup`; absent when there were none. */
  releases?: ReleaseOutcome[];
  /** The stalled pickups' items moved, or to be moved, to `pr_open` (`stalled-pr.ts`); absent when there were none. */
  prOpenMoves?: PrOpenMove[];
  /** The dispatch labels' part, where the repository turns them on. */
  labels?: LabelReport;
  /** Serialization's part, where the change-area catalog serializes an area. */
  serialized?: SerialReport;
  /** The planned pickups weighed against the work in flight (`overlap-plan.ts`): absent when it plans no pickup. */
  overlap?: import("./overlap-reasons.ts").OverlapReport;
  /** Changed-file evidence for every open pull request, including aged or unread comparisons. */
  prFiles?: import("./sources/pr-files.ts").PrFileSummary[];
  /** The board read's part: its converged pull requests placed in Ready to merge or wherever their reason says, or why it did not read; absent when it did not run. */
  board?: BoardRead;
  /** The shared records' part: which host owns the repository, and each read and write this tick made. */
  shared?: SharedReport;
  /** Where an enrolled host's hub did not serve a part of the forge's read (`hub-world.ts`): the part read on the forge instead, the failure's code and why. */
  hubNotServed?: import("./hub-forge.ts").HubNotServed[];
  /** The ranking of declared priorities on the owner host (`tick-priorities.ts`), or why it could not be made; dispatch's selection reads it only under the host's `priorities.enforce`, which orders the pickups by it. */
  priorities?:
    | import("./tick-priorities.ts").PrioritiesReport
    | { failed: string; policyInvalid?: true };
  /** The scheduled progress review's part, on the owner host when the machine file enables `progress_review` (`progress-review-tick.ts`). */
  progressReview?: import("./progress-review-tick.ts").ProgressReviewPart;
  /** Targets that need nothing from the tick, by class: a pull request's ledger class, a pickup's, or a follow-up's. */
  quiet: Array<{
    target: string;
    /** `answered-hold`: a need a person answered with the hold option, kept off Needs you for its facts (`station-answers.ts`). */
    class: LedgerClass | PickupClass | FollowupClass | "answered-hold";
    why: string;
    /** The need and its counted answer when a person chose to hide the card. */
    hidden?: import("./answered-holds.ts").HiddenAction;
    /** A notice whose cause this tick could not settle. Keep its delivery records. */
    standingNoticeKey?: string;
    /** For `claimed-carried`: the pull request that carries the item, and its drive's state. */
    carried?: {
      pr: number;
      url: string;
      drive: import("./carried-pr.ts").CarryingDrive;
    };
  }>;
}

/** A command label a pull request carries, and what the tick made of it. */
export interface LabelCommand {
  target: string;
  command: "drive" | "rearm" | "hold";
  note: string;
}

/** What the projection did with one pull request whose labels disagreed with its ledger. */
export interface LabelWrite {
  target: string;
  add: string[];
  remove: string[];
  /**
   * `written`: the forge took the change; `failed`: it refused it (a label that
   * does not exist, no permission), reported and tried again at the next tick;
   * `would`: a run without `--apply`, for a repository the machine file does
   * not list, or on a host that does not own it, writes nothing; `waits`: the
   * tick's time was spent.
   */
  outcome: "written" | "failed" | "would" | "waits";
  detail: string;
}

/** One repository's dispatch labels in a tick. */
export interface LabelReport {
  prefix: string;
  onlyLabeled: boolean;
  /** Under `only_labeled`: the open pull requests left unread, which carry no label of the set. */
  unlabeled: number;
  /** Each pull request the projection manages, and the state its ledger maps to (`null`: none; `unknown`: left as it is). */
  states: Array<{ target: string; state: string | null }>;
  commands: LabelCommand[];
  /** The stages a `hold` label kept off. */
  held: Array<{
    target: string;
    stage: Stage;
    reason: string;
    /** For a notification the hold kept off: its cause. */
    cause?: NotifyCause;
  }>;
  writes: LabelWrite[];
  /** Each managed open pull request's readiness (`readiness.ts`): granted, withdrawn, or not read and left as it is, with why; absent from a receipt written before the readiness label. */
  ready?: Array<{
    target: string;
    verdict: "ready" | "not-ready" | "unknown";
    why: string;
  }>;
  /** The tracker moves to and out of `blocked` (`actions/blocked.ts`); absent where the repository does not name that state, or nothing was moved. */
  blocked?: BlockedWrite[];
}

/**
 * One item the projection moved to or out of `blocked`: `written` when the
 * tracker took it, `skipped` when its workflow has no blocked state,
 * `failed` when it refused it (tried again next tick),
 * `waits` when the tick's time was spent or the ledger changed since the
 * tick read it (`item` is then `null`: no item was read).
 */
export interface BlockedWrite {
  target: string;
  item: string | null;
  outcome: "written" | "skipped" | "failed" | "waits";
  detail: string;
}

/** One repository's shared records in a tick (`shared-launches.ts`). */
export interface SharedReport {
  /** The medium, as the machine file's `records.shared` names it. */
  medium: "forge";
  /** This host, as its claims name it: a digest of its dispatcher's database. */
  host: string;
  /** Whether this host owns the repository's board, notifications and history rows (`owner` in the machine file). */
  owner: boolean;
  /** The other hosts whose claims this tick read say they own the repository. */
  owners: string[];
  /** Each read and write this tick made through the shared records. */
  ops: SharedOp[];
  reads: number;
  writes: number;
  /** What was left of the forge's budget as the tick started, or why it did not read. */
  budget: SharedBudget | { unreadable: string } | null;
}
