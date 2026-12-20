/**
 * What `jig dispatch dashboard`'s server and its page say to each other: the
 * tick's snapshot of the line and the two answers the page reads. Types only,
 * so the page's bundle (`dashboard/`) takes nothing from the
 * server's code with them.
 *
 * Every panel above the log reads one `LineSnapshot`: the facts as the newest
 * tick found them, written to the state database beside its receipt. A record
 * no tick holds is left out rather than guessed.
 */
import type { LaunchAction, ThreadSample } from "./launches.ts";
import type { LogRow } from "./log.ts";
import type {
  FailureCause,
  LaunchOutcome,
  NotifyCause,
  NotifyOutcome,
  ReadFailure,
  RefusedStep,
} from "./types.ts";
import type {
  Act,
  Lane,
  Placement,
} from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import type { NeedAct } from "../../shared/acts.ts";
import type { CapacitySnapshot } from "../../shared/capacity/snapshot.ts";
import type { DispatchCost } from "./capacity-state.ts";
import type { HubHealth, LineLoad, LocalView } from "./host-contract.ts";
import type {
  HostCapacity,
  LineEvidenceGap,
  LineMergeEvidence,
  LineWork,
  LineWorldState,
  QuestionRecord,
} from "./line-evidence-contract.ts";
import type {
  DashboardHealthSummary,
  HostHealthResources,
  InboxDecisionMetadata,
  LineSummaryCounts,
  MergeRankingEvidence,
  WorkEvidence,
} from "./dashboard-relay-contract.ts";

export type * from "./host-contract.ts";
export type * from "./line-evidence-contract.ts";
export type {
  ActivityInterval,
  ActivityIntervalKind,
  AnswerSubmissionState,
  DashboardHealthSummary,
  DependencyHoldRef,
  EvidenceGap,
  EvidenceGapKind,
  HealthDailyBucket,
  HostHealthCapacity,
  HostHealthResources,
  HostHealthSummary,
  InboxActorMetadata,
  InboxDecisionMetadata,
  InboxReceiver,
  InboxReceiptStatus,
  InboxSubmissionStatus,
  IssuePriority,
  LineSummaryCounts,
  MergeRankingEvidence,
  RoundEvidence,
  SharedFileRecheckHint,
  StationReceiptState,
  WorkChangeArea,
  WorkEvidence,
} from "./dashboard-relay-contract.ts";

/** The work a row is linked to: for a pull request, the items it closes or was opened from; for an item, the open pull requests that do. Absent from a line written before it was kept, and when the tick could not tell (`work-links.ts`). */
export interface LineLinks {
  items: Array<{ key: string; url: string | null }>;
  prs: Array<{ number: number; url: string }>;
}

/** One option of a framed decision, as the drive recorded it. */
export interface LineOption {
  /** Its stable typed identity; absent from a line recorded before option IDs were kept. */
  id?: string;
  details?: import("../../shared/decisions/model.ts").OptionDetail[];
  name: string;
  /** Its `Changes:`; `null` when the record gives none. */
  changes: string | null;
  /** Its `Costs:`; `null` when the record gives none. */
  costs: string | null;
  /** Whether the record's `## Recommended` names it. */
  recommended: boolean;
  /** Its place on a card, the recommended option first (`shared/decision-card.ts`); absent from a line written before it was kept. */
  number?: number;
}

/** One decision a parked drive waits on, as the drive framed it. */
export interface LineDecision {
  digest?: string;
  /** When this park of the item was made: a park made again of the same item has another time, so a pick kept for the earlier one is not carried to it. Absent on a park that records none, and from a line written before it was kept. */
  parkedAt?: string;
  decision?: import("../../shared/decisions/park.ts").ParkedDecision;
  /** The named person; absent on older parks. Routing does not restrict answers. */
  person?: string;
  /** The thread or finding the answer goes to, or a station's key (`followup`, `pickup`, `checkout`, `drive`, `launch`): `answer <key>: …`. */
  key: string;
  /** `thread`: answered by a reply on its review thread; `finding`: by an `answer <key>:` line in a comment, which a station's decision is too. */
  kind: "thread" | "finding";
  /** For a need's decision other than a park's (`shared/decisions/station.ts`): the station `jig send` answers it through, where the answer comment goes, and who framed it. Absent on a park's decision. */
  answer?: import("../../shared/decisions/station.ts").StationAnswer;
  /** The decision as the drive recorded it, one entry per line: Markdown with `## Question`, `## Options`, `## Recommended` and so on, or a sentence for a park from before parks were framed. */
  lines: string[];
  /** Its first line's question; `null` when the lines hold none in the drive's form. */
  question: string | null;
  /** Its recommendation line; `null` when it has none. */
  recommendation: string | null;
  /** The class the drive filed it under (`scope`, `destructive`, …); `null` when it names none. */
  decisionClass: string | null;
  /** Its options, in the record's order; empty for a park from before parks were framed. Absent from a line written before it was kept. */
  options?: LineOption[];
  /** The record's steps for a person, each a command or a named action; empty for `None.`. Absent from a line written before it was kept. */
  steps?: string[];
  /** The answers that keep it waiting, each person's latest (`shared/decision-card.ts`); absent when it has none. */
  answers?: import("../../shared/decision-card.ts").ShownAnswer[];
  /** Why those answers do not settle it; absent when it has none. */
  answerState?: import("../../shared/decision-card.ts").AnswerState;
  /** For a need's decision: why its answers could not be read this tick; absent when they were. */
  unread?: string;
  /** For a need's decision: the answer the tick acted on, once, and how its step went (`null` while it has not written it); absent when no answer counted. */
  acted?: {
    /** The counted comment URL and time, to match a posted answer to its outcome. */
    answer?: string;
    option: string;
    author: string;
    /** The system that named `author`, when the dashboard's own send vouched for it. */
    authenticatedBy?: "forge" | "tracker" | "tailnet";
    outcome: "done" | "refused" | "held" | null;
    detail: string | null;
  };
  /** The question's durable record: its identity, its framing, who receives its answer, and what was sent and done (`question-record.ts`); absent from a line written before it was kept. */
  questionRecord?: QuestionRecord;
  /** Durable Inbox question/option-version/receiver/actor/submission/receipt metadata; absent in older version-1 snapshots. */
  inbox?: InboxDecisionMetadata;
}

/** A park on a ledger the tick read, kept so the next tick can tell how it left (`park-events.ts`). */
export interface LinePark {
  repo: string;
  pr: number;
  key: string;
  kind: "thread" | "finding";
  digest?: string;
  /** When it was parked: with the key and digest, the occurrence's identity; absent on a park from before parks were timed. */
  parkedAt?: string;
  /** The class it was parked under; `null` when it names none. */
  class: string | null;
  /** The answers the tick read for it, each person's latest; absent when it read none. */
  answers?: import("../../shared/decision-card.ts").ShownAnswer[];
}

/** How a cause's notification went, at the newest tick. */
export interface LineNotified {
  /** When it was delivered; `null` while it has not been. */
  at: string | null;
  outcome: NotifyOutcome["outcome"];
  workspace: string | null;
  /** Why it has not reached a person, for a notice that waits or was lost (held for room in the comment, its destination unreachable); absent otherwise. */
  detail?: string;
}

/**
 * Causes that wait on a person and on nothing else: what the tick notifies,
 * an item assigned by someone who cannot write, an epic whose execution plan
 * holds children no rule will release, and an account the tracker
 * preflight holds a repository's tracker stages back on (`preflight.ts`),
 * which it only reports.
 * The failure ledger's causes are about the dispatcher, not a piece of work,
 * and are on the receipt instead.
 */
export type NeedCause =
  | Exclude<NotifyCause, "waiting" | "drifting" | "ready" | FailureCause>
  | "assigner-cannot-write"
  | "epic-plan"
  | "epic-acceptance-needed"
  | "epic-acceptance-ready"
  | "epic-acceptance-followups"
  | "epic-acceptance-rejected"
  | "tracker-unreachable"
  | "account-sign-in"
  | "account-credential-command"
  | "account-startup"
  | "account-credit"
  | "low-quota"
  | "calls-failing"
  | "probe-floor"
  | "state-storage"
  | "dispatch-local-settings";

/** Whether a need is an infrastructure anomaly the dispatcher can name, or a person's decision (`line-anomalies.ts`). */
export type NeedCategory = "anomaly" | "decision";

/** Anomalies of one repository sharing a cause, a stage and a signature, folded into one card. */
export interface LineIncidentMember {
  /** The member's identity on the line. */
  target: string;
  /** When this member first appeared. */
  since: string;
  /**
   * The member's own fields, retained when an incident card is expanded
   * after a partial read. Older snapshots have no details and use the
   * incident representative as their compatible fallback.
   */
  details?: Omit<LineNeed, "incident" | "covers">;
}

/** Anomalies of one repository sharing a cause, a stage and a signature, folded into one card. */
export interface LineIncident {
  /** The root cause's kebab-case name, as the need's `signature`. */
  signature: string;
  /** How many needs it folds. */
  count: number;
  /** Every target it folds, the earliest first, with its own retained line fields. */
  members: LineIncidentMember[];
  /** When the earliest and the latest of them began. */
  firstSeen: string;
  lastSeen: string;
}

/** One thing the line waits on a person for. */
export interface LineNeed {
  cause: NeedCause;
  /** An infrastructure anomaly or a person's decision. Absent from a line written before it was kept; a reader then takes it as a decision. */
  category?: NeedCategory;
  /** For an anomaly: its root cause's kebab-case name, such as `followup-rapid-exit` or `reviewer-failed`. */
  signature?: string;
  /** For anomalies folded into one card: how many, which, and since when. */
  incident?: LineIncident;
  /** Set when the need requires urgent human attention (for example a shared account nearing or hitting its quota limit). */
  urgent?: true;
  /** What the person does about it (`shared/acts.ts`). Absent from a line written before it was kept; a reader then derives it the same way. */
  act?: NeedAct;
  /** The stage it is about. */
  stage: LaunchAction | "steer";
  repo: string;
  /** `PR #7`, `ENG-4`. */
  target: string;
  pr: number | null;
  item: string | null;
  /** Where to act on it; `null` when no record gives a link. */
  url: string | null;
  title: string | null;
  links?: LineLinks;
  /** When the cause began, as far as the records say: a stop's last ledger write, else its first notification, else this tick. */
  since: string;
  /** The tick's reason, verbatim. */
  reason: string;
  /** The question a stage stopped on for a person: its run's closing report's `question`, else its `Question:` line, as a follow-up's or a pickup's; `null` when it stated none. A park's questions are its decisions'. */
  question?: string | null;
  /** What the run the need is about concluded, from its closing report, shown beside the question as context; absent when the run left no report. */
  concluded?: string | null;
  /** For a park: the decisions still unanswered, oldest first. */
  decisions: LineDecision[];
  notified: LineNotified | null;
  /** The workspace holding this work; null when no record identifies one. Older version-1 snapshots may omit it. Independent of the notification destination. */
  workspace?: string | null;
  /** For a double claim: the workspaces that hold the item. */
  workspaces: string[];
  /** For a stuck launch record: its id, which `jig dispatch clear` takes. */
  stuckRecord?: string | null;
  /** For a group of releases: the tracker item of every release it lists; for an incident: every other target it folds. */
  covers?: string[];
  /** For a drive a launch nobody can show running holds: when the hold began, later of the launch and the stop. */
  heldSince?: string | null;
  /** Live hub world state overlaid onto this need when newer than the host report. */
  world?: LineWorldState;
  /** The enrolled host that reported this fact (present on hub-sourced views). */
  host?: string;
  /** The reporting host's display name. */
  hostName?: string;
}

/** A person hid this need. Older snapshots can read the note alone. */
export interface LineAnsweredHold {
  repo: string;
  target: string;
  why: string;
  need?: LineNeed;
  heldBy?: Pick<
    import("../../shared/decision-card.ts").ShownAnswer,
    "author" | "at" | "note"
  >;
  host?: string;
  hostName?: string;
}

/** An account's wall as the newest tick read it. */
export interface LineWall {
  /** When it lifts. */
  resetAt: string;
  /** Where the reset came from: the drive's record, or the backoff. */
  source: string;
}

/** One usage window of a plan or subscription that reports them, as last read. */
export interface LineUsageWindow {
  /** `short` (Codex <=24h), `rolling` (five hours), `weekly` or `monthly`. */
  name: string;
  /** `ok`, `reserved` (at or above declared reserve), `rate-limited` once the window is spent, or `reset` after the stored window ends. */
  status: string;
  /** Null after the stored window ends. */
  percent: number | null;
  resetsAt: string;
  /** Full length of this window in seconds, when supplied by the usage source. */
  durationSec?: number;
  /** Declared free-percent reserve for this window, when configured. */
  reserve?: number;
}

/** An account's usage windows as last read (`usage-windows.ts`, `codex-usage.ts`). */
export interface LineUsage {
  /** When the windows were read; `null` when no read has succeeded. */
  readAt: string | null;
  /** When a cached reading stops being current, if the source sets a lifetime. */
  expiresAt?: string;
  windows: LineUsageWindow[];
  /** The last read, when it failed or could not be read. */
  failure: { at: string; code: string; reason: string } | null;
  /** Set when usage telemetry could not be read for this account. */
  unread?: string;
}

/** A provider account's daily cap and budget reading, in micro-dollars. */
export interface LineSpendCap {
  capMicros: number;
  /** The configured per-run ceiling, when set. */
  perRunMicros: number | null;
  /** Today's known costs, including the reported part of partly known costs. */
  spentMicros: number | null;
  /** Running reservations and the reservations kept for passes with unknown cost. */
  reservedMicros: number | null;
  /** Sum of costs and reservations, or null when the budget could not be read. */
  usedMicros: number | null;
  unavailable: boolean;
  day: string;
  zone: string;
  resetAt: string;
}

/** One account on this machine. */
export interface LineAccount {
  /** Absent on snapshots written before host-local weights were supported. */
  weight?: { configured: number | null; effective: number; reason: string };
  name: string;
  vendor: string;
  /** The provider billed by a provider account. */
  provider?: string;
  /** Configured account model, when set. */
  model?: string;
  harness?: string;
  billing?: "subscription" | "flat-rate" | "pay-per-token";
  spendCap?: LineSpendCap;
  /** Worker roles that list this account as a candidate. */
  workerRoles?: string[];
  /** Sessions the dispatcher may hold on it at once. */
  cap: number;
  /** The slots kept free for `jig worker` (`accounts[].reserve_for_workers`), which dispatch admits no launch into; absent when 0 or unset. */
  reserveForWorkers?: number;
  /** Slots held: launch records holding one (a takeover and the record it replaces on the same account count once), and the live drivers no such record accounts for (`drivers`). */
  held: number;
  /** Dispatcher slots held, equal to `held` in snapshots with the worker overlay. */
  dispatchHeld?: number;
  /** Active worker slot leases. Absent when the leases could not be read. */
  workerHeld?: number;
  /** Why worker slot occupancy is unknown. */
  workerLeasesUnread?: string;
  /** The launching stages it serves, when the machine file narrows them (`accounts[].stages`); absent, every one. */
  stages?: string[];
  /** The pickup complexity tiers it serves, when the machine file narrows them (`accounts[].tiers`); absent, every one. */
  tiers?: string[];
  /** Each capped launching stage's slots held against its cap (`accounts[].stage_caps`); absent when none is capped. */
  stageCaps?: Record<string, { held: number; cap: number }>;
  /** Outside consumers declared as sharing this account (`accounts[].outside_consumers`); absent when unshared. */
  outsideConsumers?: string[];
  /** Declared free-percent reserve per usage window (`accounts[].reserve`); absent when none. */
  reserve?: Record<string, number>;
  wall: LineWall | null;
  /** A launch ended on this account's wall and the wall was never recorded: no launch is admitted until a person clears that record. */
  wallUnrecorded: boolean;
  /** Why a drive's pass is never admitted on it; `null` when it is. */
  notAdmitted: string | null;
  /** Its usage windows, for a plan whose windows are read; absent for any other account. */
  usage?: LineUsage;
}

/** A live driver on the host that no launch record holding its stage accounts for: it holds a slot of the account its passes bill. */
export interface LineDriver {
  pr: number;
  /** The tree it works; `null` when its lock carries no diagnostics. */
  worktree: string | null;
  /** The listed account whose slot it holds; `null` when no listed account answers it, and then it holds none. */
  account: string | null;
  /** Why `account` is `null`; `null` otherwise. */
  accountReason: string | null;
  /** The account identity its passes bill, as the driver resolved it; `null` when unresolved. */
  identity: string | null;
  vendor: string | null;
  /** `pickup`: a pickup armed it and has ended; `dispatcher`: a drive launch of the dispatcher's whose record has ended; `unrecorded`: no launch record (a person or a repair session). */
  startedBy: "pickup" | "dispatcher" | "unrecorded";
  /** The ended launch record that started it; `null` when unrecorded. */
  record: string | null;
  pid: number;
  since: string;
  log: string | null;
}

/** An agent's state as the runtime reports it, for an interactive session. */
export interface LineAgent {
  /** The runtime's own word: `working`, `waiting`, `blocked`, `done`, … */
  state: string;
  /** When it entered that state; `null` when the runtime does not say. */
  since: string | null;
}

/** A session that holds a slot. */
export interface LineSession {
  record: string;
  account: string;
  vendor: string;
  repo: string;
  stage: LaunchAction;
  target: string;
  pr: number | null;
  item: string | null;
  url: string | null;
  title: string | null;
  links?: LineLinks;
  createdAt: string;
  /** The launch record's state. `unknown`: its claim is from another boot or does not read; it holds its slot until a person clears it. */
  launch: "pending" | "alive" | "unknown";
  /** Why the state is `unknown`; `null` otherwise. */
  launchReason: string | null;
  /** Set when the record is pending and no tick launches it again (both launches unanswered, or a follow-up's replay not provably safe): why. It needs a person, and holds its slot until they clear it. Absent from a line written before it was kept. */
  stuck?: string | null;
  /** `null` for a drive's headless pass, whose process is the only runtime record. */
  agent: LineAgent | null;
  /** A drive's ledger round; `null` for any other stage or when it does not read. */
  round: number | null;
  /** A drive's unresolved threads, the first time a tick saw each round. Unseen rounds are gaps. */
  samples: ThreadSample[];
  /** A drive's last ledger write; `null` when it does not read. */
  heartbeat: string | null;
  /** The pass deadline a drive runs under, in seconds; `0` for none, `null` when not recorded. */
  passTimeoutSec: number | null;
  workspace: string | null;
  /** For a takeover: the record it replaces. */
  replaces: string | null;
  /** The usage-limit wall an interactive session last met; `null` when it has met none. */
  episode: {
    observedAt: string;
    resetAt: string | null;
    /** The vendor's own words, on one line. */
    evidence: string;
    /** Whether the wall was still the session's last record at the newest read. */
    last: boolean;
  } | null;
  /** The nudge sent for that wall; `null` when none was. */
  nudge: { at: string; delivery: string; detail: string } | null;
  /** Set when the stage breaks its expectation: the tick's reason, verbatim. */
  drifting: string | null;
  /** Set when the session has waited past `blocked_after`: the tick's reason, verbatim. */
  waiting: string | null;
  /** Governed per-round observations, missing-evidence gaps, change areas, and activity intervals; absent in older version-1 snapshots. */
  workEvidence?: WorkEvidence;
  /** Live hub world state overlaid onto this session's PR when newer than the host report. */
  world?: LineWorldState;
  host?: string;
  hostName?: string;
}

/** One piece of work in flight a pickup waits on for its overlap (`overlap-reasons.ts`). */
export interface OverlapRef {
  kind: "pull request" | "pickup";
  /** `#123` for a pull request; the item's key for a pickup. */
  ref: string;
  /** As the tick found it: `open`, `open, quiet`, `claimed`, `running`, or `would be admitted ahead of it` for a pickup the hypothetical admission plan (not the launch order) takes first. */
  state: string;
  url: string | null;
}

/**
 * Why a wanted pickup waits on overlap, as a structured reason: the relation
 * word, the item, the work it waits on and how many, and the text a person
 * reads (design/overlap-aware-admission.md § The reason a person sees).
 */
export interface OverlapReason {
  relation: "waits on overlap" | "waits on the overlap bound";
  item: string;
  on: OverlapRef[];
  /** For overlap, the pieces of work it shares paths with; for the bound, the pieces of work in flight that change the file. */
  count: number;
  text: string;
}

/** Where a queued target came from: the record that wants it. */
export type QueueSource =
  | "re-armable"
  | "label drive"
  | "held"
  | "assigned"
  | "merged";

/** The stage a queued target waits for. */
export type QueuedStage = "pickup" | "rearm" | "followup" | "epic-accept";

/**
 * What will happen to a queued target, which is how the page orders them:
 * `starts` when a tick finds a free slot; `held` behind a serialized leader or
 * a person's label; `followup-held`, a merged pull request whose follow-up a
 * person's hold label stands down until a person releases it; `reported` and
 * not started, whatever waiting; `never` refused by a check it will fail
 * again.
 */
export type QueueGroup =
  | "starts"
  | "held"
  | "followup-held"
  | "reported"
  | "never";

export interface LineQueued {
  source: QueueSource;
  group: QueueGroup;
  /** The stage its record names it waits for; absent when no record names one, as a hold that does not repeat the stage it kept off. */
  stage?: QueuedStage;
  repo: string;
  target: string;
  pr: number | null;
  item: string | null;
  url: string | null;
  title: string | null;
  links?: LineLinks;
  /** The record's own reason, verbatim. */
  why: string;
  /** Whether a converged drive went stale: finished well once, and the world moved. */
  stale: boolean;
  /** For an assigned item: who assigned it. */
  assignedBy: string | null;
  /** For a pull request held behind a serialized leader. */
  hold: { leader: number; area: string; since: string } | null;
  /** The person and time recorded by a pickup hold. */
  pickupHold?: { by: string; at: string };
  /** What the newest tick's launch of it did, and, for a follow-up held back this tick, what it waits on; `null` when it did not try. */
  launch: {
    outcome: LaunchOutcome["outcome"];
    detail: string;
    waitsOn?: LaunchOutcome["waitsOn"];
  } | null;
  /** For a pickup: why it waits on the work in flight it overlaps; absent when it does not, and from a line written before overlap was reported. */
  overlap?: OverlapReason;
  /** For a pickup whose footprint is unknown or derived from labels alone: the note beside its rank (`footprint unknown: …`), whether or not it waits. */
  footprint?: string;
  /** Live hub world state overlaid onto this queued target when newer than the host report. */
  world?: LineWorldState;
  host?: string;
  hostName?: string;
}

/** What stopped the newest tick that tried to open a repository, in parts (`LineRepo.refusal`). */
export interface LineRefusal {
  step: RefusedStep;
  failure?: ReadFailure;
}

/** One repository the machine file lists. */
export interface LineRepo {
  /** `null` when the forge could not say which repository the path is. */
  slug: string | null;
  /** The repository's visual icon as a bounded base64 SVG or PNG `data:` URI; absent when the repository has none. */
  icon?: string;
  /** How many pieces of work its bound left out of `LineSnapshot.work`; absent when it left none out, and for a hub viewer granted listed repositories, who is not told. */
  workOmitted?: number;
  /** Some of its work records did not read and were left out; safe to show a listed-repository viewer, without how many or which. */
  workUnread?: true;
  /** The slug this path last had, kept while reports find none, so a repeated failure still recovers it. On an entry that read nothing and kept an earlier part, the slug that part is under, whatever slug the newest attempt found. */
  lastSlug?: string;
  path: string;
  /** The stages the machine file enables for it. */
  stages: string[];
  /** The resolved repository pickup policy and where each value came from. */
  prioritiesStartPolicy?: import("../../shared/priorities/start-policy.ts").StartPolicy;
  /** Its configured tracker (`issue_tracker.adapter`: `github`, `linear`, `jira`, …; GitHub when the configuration names none); `null` when its tracker configuration does not read; absent from a line written before it was kept, and when the tick could not open the repository. */
  tracker?: { adapter: string; repository?: string } | null;
  /** Why nothing could be dispatched for it at the newest tick that tried; `null` when it was read. Beside an earlier tick's `runId` when that tick's part of the line was kept because this one could not identify the repository. */
  refused: string | null;
  /**
   * `refused` in parts, so the page can lead with one short line and keep
   * `refused` for what it shows on expanding: the step opening the
   * repository stopped at and, when a failed call stopped it, that call's
   * failure (its class, when a rate limit clears, and whose credential
   * quota stopped it, and whether only the dispatcher's share). Absent beside a refusal written before it
   * was kept and beside one no step names, where the page shows `refused`
   * whole.
   */
  refusal?: LineRefusal;
  /** The records that did not read at the newest tick; `shadow` marks one a delegated merge policy in shadow mode recorded, as the merging stage would have. */
  failedReads: Array<{
    record: string;
    source: string;
    detail: string;
    shadow?: true;
    /** A shadow's read about one pull request: its number. */
    pr?: number;
  }>;
  /** Reads that could hide a waiting card, with the affected targets. */
  waitingUnread?: string[];
  /** What each record's read said about what this repository has, such as no pickups. */
  notes: string[];
  /** What its delegated merge policy, in shadow mode, decided at the newest tick: each candidate's refusal, or the merge it would have sent. A read the shadow failed stays in `failedReads`, marked `shadow`. Absent when the shadow decided nothing. */
  shadowMerges?: Array<{ detail: string; pr?: number }>;
  /** What its real delegated merge policy refused at the newest tick after reading the evidence. Absent when no such refusal occurred. */
  mergeRefusals?: Array<{ detail: string; pr?: number }>;
  /** Why the board read did not place its converged pull requests at the newest tick; `null` when it did, absent when it did not run. */
  boardUnread?: string | null;
  /** Cards beyond the line's per-repository bound; absent before Ready was read. */
  readyOmitted?: number;
  /** The tick that last read it: this line's own, or an earlier one whose part of the line (its needs, queue, sessions and Ready cards) the ticks since kept because they did not read it. Absent from a line written before parts were kept. */
  runId?: string;
  /** When that tick started. Absent from a line written before parts were kept, and from an entry that no tick has read. */
  readAt?: string;
  /** Set when the newest tick that tried got no further than opening the repository, or a defect stopped its turn before its needs were planned from what it read (`refused` says why), so it brought no part of the line, even with a slug. */
  unobserved?: true;
  /** When the newest tick that tried started, read or refused: what ticks that write out of order are ordered by, apart from `readAt`. Set only on an entry that kept an earlier tick's part. */
  triedAt?: string;
  /**
   * Set when the newest tick had no credential for the repository's tracker
   * (`line-keyless.ts`): its tracker part (the item cards, the needs about
   * items, the carried items) is from the last reading that had one, the
   * tick `runId` that started at `readAt` (`null` when no tick has read it
   * with one), and `reason` says what was missing (`no Linear key configured`).
   */
  trackerKept?: { readAt: string | null; runId?: string; reason: string };
  /** When the hub last observed a live world fact newer than this repository's host report. */
  worldObservedAt?: string;
  host?: string;
  hostName?: string;
}

/**
 * One pull request as the tick's board read placed it: in a lane of Ready to
 * merge (merge now, approve first, update next), or wherever its reason says,
 * with the act that settles it or what it waits for. A pull request reaches
 * Ready to merge by either route, its drive converged or finished by hand,
 * and one there carries the readiness label (`jig:ready`), the merge signal.
 */
export interface LineReady {
  repo: string;
  pr: number;
  url: string;
  /** Its title: text the pull request's author wrote, shown as quoted text. */
  title: string;
  links?: LineLinks;
  /** The head the drive verified, or on the facts route the head the facts were read at. */
  head: string;
  place: Placement;
  /** How it reached its place: `drive` (its drive converged at this head) or `facts` (finished by hand); `null` while neither applies; absent from a line written before the facts route. */
  route?: "drive" | "facts" | null;
  /** A person's hold label is on it: a fact shown on the card, which keeps nothing from Ready to merge; absent from an older line. */
  held?: boolean;
  /** Its lane, for a pull request in Ready to merge; `null` elsewhere. */
  lane: Lane | null;
  /** What the card says, in the board's own words. */
  says: string;
  /** The person's act that settles it, or `null` when it settles by waiting. */
  act: Act | null;
  /** What it waits for, when it settles by waiting; `null` when it waits on a person. */
  waitingFor: string | null;
  /** For merge now: the merge command pinned to the verified head; `null` when withheld or not in merge now. */
  command: string | null;
  /** Which value withheld the command; `null` when none did. */
  withheld: string | null;
  /** The reviewers or teams a review is requested from, as requested: logins the forge gives. */
  requested: string[];
  /** The checks failing on its head, by name: text the checks' apps wrote, at most `MAX_FAILING`. */
  failing: string[];
  /** Failing check names beyond this card's bound. */
  failingOmitted: number;
  /** The Ready conditions, each met (`true`), not (`false`) or not read (`null`). */
  conditions: Array<{ name: string; met: boolean | null; fact: string }>;
  /** The pull requests that wait behind it in a serialized area. */
  unblocks: number[];
  /** What ranks it and what merging it does; absent from a line written before it was kept. */
  evidence?: LineMergeEvidence;
  /** When it converged, as its ledger last wrote; on the facts route, when the facts were read. */
  since: string;
  /** Governed Merge ranking evidence (priority, confirmed dependency holds, deduplicated high-risk lines, recheck hints); absent in older version-1 snapshots. */
  mergeEvidence?: MergeRankingEvidence;
  /** Governed per-round observations, gaps, change areas, and activity intervals; absent in older version-1 snapshots. */
  workEvidence?: WorkEvidence;
  /** Live hub world state overlaid onto this Ready card when newer than the host report. */
  world?: LineWorldState;
  host?: string;
  hostName?: string;
}

/** One repository's turn in a recent tick. */
export interface LineTickRepo {
  /** Its slug; its path when the forge could not say which repository it is. */
  repo: string;
  /** The milliseconds its phases took, added up: phases run beside each other count each. */
  ms: number;
  /** Milliseconds per phase of its turn (`open`, `tracker`, `forge`, …); empty for a turn that timed none. */
  phasesMs: Record<string, number>;
  /** The phase a defect stopped its turn in; `null` when none did. */
  defect: string | null;
}

/** How one recent tick ran, as its receipt recorded it (`tick-health.ts`). */
export interface LineTick {
  runId: string;
  startedAt: string;
  /** From its start to the write of the line. */
  tookMs: number;
  exitStatus: number;
  /** Whether it read every repository the machine file lists, rather than a wake-up's few. */
  sweep: boolean;
  /** Milliseconds per phase of the tick itself (`start`, `repos` or `observe`, `wait` and `act`, then `close` up to the line's write); empty for a receipt that timed none. */
  phasesMs: Record<string, number>;
  repos: LineTickRepo[];
  /** The forge's rate budget, as the tick read it; `null` when it read none. */
  budget: { remaining: number; limit: number } | null;
  /** The paths of the repositories another tick held, which this one neither read nor acted on. */
  busy: string[];
  /** The optional reads it skipped because the forge's budget was low; `null` when it skipped none. */
  lowBudget: string[] | null;
  /** The defects it recorded: its own, its repositories' and their stages'. */
  defects: number;
  /** The repositories it reported on and got no further than opening, as `repos` names them; a repository a defect stopped later read what its earlier phases did. Absent from an entry written before refusals were kept. */
  refused?: string[];
}

/** One enrolled host as the hub reports it on a multi-host dashboard. */
export interface LineHost {
  host: string;
  name: string;
  incarnation: string | null;
  version: string | null;
  repositories: string[];
  lastReportAt: string | null;
  health: "green" | "stale";
  /** What this host's reports leave out of the snapshot, and why: `work` while its lines carry no work evidence. Absent when they leave nothing out. */
  gaps?: LineEvidenceGap[];
  /** What its last report said of its slots; absent for a host that does not report it, and for a viewer who may not see the whole fleet. */
  capacity?: HostCapacity;
  /** Machine load resources (owner scope only); absent in older snapshots or for non-owner viewers. */
  resources?: HostHealthResources;
}

/** The line as one tick found it. */
export interface LineSnapshot {
  /** Sources of live machine settings used by this tick. */
  localSources?: Record<string, string>;
  /** Effective values of the settings listed in localSources. */
  localValues?: Record<string, unknown>;
  /** Where the priorities enforcement setting came from, when the local file supplied it. */
  prioritiesEnforceReason?: string;
  version: 1;
  runId: string;
  startedAt: string;
  finishedAt: string;
  /** How the tick ended; from a hub, the first failure among its hosts' ticks. `null` when no host says, and for a viewer whose grant lacks fleet visibility. */
  exitStatus: number | null;
  /** Whether the tick launched what the machine file enables. */
  apply: boolean;
  /** Why `--apply` was asked for and nothing was started; `null` when not withheld. */
  applyWithheld: string | null;
  /** How often the timer ticks. */
  intervalMs: number;
  /** The longest of the recent ticks, so a long tick does not read as a stopped timer. */
  longestTickMs: number;
  /** The recent ticks' durations, which each tick carries on to the next. */
  recentTicksMs?: number[];
  /** How the recent ticks ran, the oldest first, this one last; a tick that does not replace the line still adds its entry. Absent from a line written before ticks were kept. */
  ticks?: LineTick[];
  /** The plugin version the tick ran; `null` for a viewer whose grant lacks fleet visibility. */
  plugin: string | null;
  /** The host's IANA time zone, which a server on a copy of the database may not share. */
  timeZone?: string;
  accounts: LineAccount[];
  /** The account of the last launch, which the next admission rotates from; `null` before any. */
  lastAccount: string | null;
  sessions: LineSession[];
  /** The host's live drivers no session accounts for, each holding a slot of its account; absent from a line written before they were counted. */
  drivers?: LineDriver[];
  /** Why the host's live drivers could not be read, when they could not: `drivers` is then absent and `accounts[].held` counts launch records only. */
  driversUnread?: string;
  needs: LineNeed[];
  /** Decisions answered with hold, still visible until their facts change; absent in older snapshots. */
  answeredHolds?: LineAnsweredHold[];
  /** What left the line recently, newest first, and the answers that did not settle their need (`need-leaves.ts`); absent from a line written before leaves were kept. */
  settled?: LineSettled[];
  /** Claimed items no session holds that an open pull request carries while its drive is live (`driving`) or converged, and so not asked about as stalled pickups; absent in older snapshots. */
  carried?: LineCarried[];
  queue: LineQueued[];
  /** The converged pull requests the board read placed, Ready to merge first in its order; absent from a line written before the board read. */
  ready?: LineReady[];
  /** The evidence of each piece of work on the line: its rounds, its time and its size (`line-work.ts`); absent from a line written before it was kept, and from a hub none of whose hosts reports it (`LineHost.gaps` says why). */
  work?: LineWork[];
  /** The host's load as the tick read it, and what it held or would hold; absent from a line written before the load factor. */
  load?: LineLoad;
  repos: LineRepo[];
  /** Every park on the ledgers the tick read, and those it held before whose ledger it could not read; absent from a line written before parks were kept. */
  parks?: LinePark[];
  /** The resolution receipts the tick has written to the outcome log, by park occurrence, while a ledger it read still lists them. */
  ingested?: string[];
  /** Enrolled hosts feeding this multi-host view (present when sourced from a hub). */
  hosts?: LineHost[];
  /** The hub's own health report (present when sourced from a hub). */
  hubHealth?: HubHealth;
  /** Viewer-scoped aggregate counts derived strictly from records visible to the viewer; absent in older snapshots. */
  summary?: LineSummaryCounts;
  /** When the hub last observed a live world fact overlaid onto this snapshot. */
  worldObservedAt?: string;
  /** Server-aggregated Health summary (stale-excluded capacity, deduplicated merges, pooled cycle-time median); absent in older snapshots. */
  health?: DashboardHealthSummary;
}

/** Who settled a need that left the line: a person, the tick (a rule of the line), the steward (a record the tick applied), or no one (its facts changed). */
export type SettledBy = "person" | "tick" | "steward" | "facts";

/**
 * One need that left the line, or an answer that did not settle its need
 * (`outcome` held or refused: its card stays open). One answer that settles
 * several needs is one entry listing every target.
 */
export interface LineSettled {
  repo: string;
  /** What it settled, one target or, for one answer that settled several, all of them. */
  targets: string[];
  cause: NeedCause | null;
  /** The act the need asked of a person (`shared/acts.ts`), when the line knew it. */
  act?: NeedAct;
  title: string | null;
  url: string | null;
  /** The question or act the need carried. */
  question: string | null;
  /** When it left the line, or when the answer was taken. */
  at: string;
  outcome: "left" | "held" | "refused";
  by: SettledBy;
  /** The person's login, the rule's name, or the steward's record; `null` when its facts changed. */
  who: string | null;
  /** Where the person answered; `null` when it was not an answer. */
  via: string | null;
  option: string | null;
  recommended: boolean | null;
  /** What was done, or what changed, in words. */
  how: string;
  /** The answer's link, when it was an answer. */
  answer: string | null;
  /** The answer's occurrence (its comment link and the time it was counted from, or the park's digest and time): what makes entries one answer. */
  occurrence?: string | null;
  /** The durable records of the questions it settled, in the order of `targets`; absent from an entry written before they were kept, and for a need that asked no question. */
  questions?: QuestionRecord[];
  host?: string;
  hostName?: string;
}

/** A claimed item an open pull request carries, as the tick read it (`carried-pr.ts`). */
export interface LineCarried {
  repo: string;
  /** The item's key. */
  target: string;
  pr: number;
  url: string;
  /** The drive's state: `parked` on a person's question, `stopped` for a re-arm or a re-drive, `unplaced` while the forge leaves it undecided. */
  drive: "driving" | "converged" | "parked" | "stopped" | "unplaced";
  /** The tick's reason, verbatim. */
  why: string;
  host?: string;
  hostName?: string;
}

/** `GET /state`. */
export interface StateAnswer {
  /** The server's clock, so ages hold on a device whose clock is off. */
  now: string;
  /** The host's IANA time zone, in which every time on the page is shown: the tick's, else the server's own. */
  timeZone: string;
  /** The server's plugin version and the database's schema. */
  plugin: string | null;
  schema: number;
  /** `null` until a tick from the machine file has written one. */
  line: LineSnapshot | null;
  /** The local loop's newest reading of the host, shown beside the line; `null` before the loop wrote one, absent from a server before the loop. */
  local?: LocalView | null;
  /** Why the local loop's view did not read, when it did not: `local` is then `null` though a view was written. */
  localUnread?: string;
  /** Opaque hub feed cursor for change-driven refresh (`GET /changes`); absent on local SQLite sources. */
  cursor?: string;
}

/** The windows the page names. `range` is `from` and `to`. */
export type WindowName = "today" | "yesterday" | "7d" | "30d" | "range";

/** A bad class that recurs on one stage of a repository: on at least three of the last seven host days (`recurring.ts`). */
export interface RecurringClass {
  class: string;
  repo: string;
  stage: string;
  /** Whether it occurred each host day, the oldest first, seven entries. */
  nights: boolean[];
  /** How many rows over those seven days. */
  rows: number;
}

/** `GET /rows`. */
export interface RowsAnswer {
  window: WindowName;
  from: string;
  to: string;
  /** Rows the filter keeps per class, ignoring the class filter so another class can still be chosen. */
  counts: Record<string, number>;
  /** Rows the whole filter keeps. */
  total: number;
  /** The newest rows of those, at most `MAX_ROWS`, newest first. */
  rows: LogRow[];
  truncated: boolean;
  /** The values each filter takes in the window. */
  options: {
    repo: string[];
    stage: string[];
    account: string[];
    class: string[];
    /** The closing-report causes the window's ended rows name. */
    cause: string[];
    /** Who wrote the window's ended rows' closing reports (`none` for a run that left none). */
    by: string[];
  };
  /** Bad classes that recur per repository and stage, over the seven host days to now, whatever the window. */
  recurring: RecurringClass[];
  /** Whether the log holds any row at all, in any window. */
  logHasRows: boolean;
}

/** What a read answers with: the value, or a coded failure and a reason for a person. */
export type Answer<T> =
  | { ok: true; value: T }
  | { ok: false; failure: { code: string; reason: string } };

/**
 * The launches running at once over the report window, for the Capacity view's
 * sparkline: at most one bucket an hour, so a week carries at most a
 * `MAX_CONCURRENCY_BUCKETS` series. It belongs to this read alone, never to
 * the shared snapshot.
 */
export interface DashboardConcurrencyHours {
  /** The length of each bucket, in minutes. */
  stepMinutes: number;
  /** Each bucket's start and the launches running at once in it, the earliest first. A series is never empty. */
  buckets: Array<{ at: string; launches: number }>;
  /**
   * Whether every launch that could have run in the window was read. `false`
   * when a launch record did not read, or one still open started before the
   * read's look-back: each bucket then holds at least the launches it counts,
   * so its peak is a floor.
   */
  complete: boolean;
}

/** The longest hourly series a read carries: a week of buckets. */
export const MAX_CONCURRENCY_BUCKETS = 168;

/** Consumption for the dashboard's own dispatcher and workers over the same recent window. */
export type DashboardCapacity = Pick<
  CapacitySnapshot,
  "schema" | "generatedAt" | "window" | "stages" | "workers" | "unread"
> & {
  /** Costs read from pass-usage rows for counted dispatch launches. */
  dispatchCost?: DispatchCost;
  /** The hourly concurrency beside the snapshot; absent from a collector that did not read it. */
  concurrencyHours?: DashboardConcurrencyHours;
};
