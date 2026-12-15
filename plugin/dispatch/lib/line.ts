/**
 * The line as one tick found it (`LineSnapshot`), built from what the tick
 * read and did, for the dashboard. It is a pure function of those records: the
 * tick has already paid for every read, and the dashboard may run where none
 * of them can be made (`line-store.ts`).
 *
 * What no record holds is left out rather than guessed: an agent's state for a
 * headless pass, a link for an item whose tracker gives none.
 */
import type {
  LineAccount,
  LineDecision,
  LineLinks,
  LineNeed,
  LineRepo,
  LineSession,
  LineSnapshot,
  NeedCause,
} from "./dashboard-contract.ts";
import type { LaunchAction, ReadRecord } from "./launches.ts";
import { pullUrl } from "./forge.ts";
import { itemBases, itemLinkFrom } from "../../shared/item-links.ts";
import { actOfNeed, NEED_ACTS, type NeedAct } from "../../shared/acts.ts";
import { decisionOf } from "./line-decision.ts";
import {
  type StationContext,
  stationContextOf,
  stationDecision,
} from "./line-station.ts";
export { decisionOf } from "./line-decision.ts";
import { holds, targetOf } from "./launches.ts";
import { unplacedNeedCause } from "./person-pickup-holds.ts";
import { isFailureCause } from "./failure-notices.ts";
import { type LedgerFindings, outboundNeeds } from "./outbound-report.ts";
import { preflightNeeds } from "./preflight.ts";
import { groupItems } from "./release-groups.ts";
import {
  boardUnread,
  type ReadyEvidenceContext,
  readyEvidenceContext,
  readyOf,
  storedDrive,
  withReadyMergeEvidence,
} from "./line-ready.ts";
import { withNeedInboxMetadata } from "./dashboard-inbox.ts";
import { summarizeLine } from "./dashboard-viewer-scope.ts";
import {
  type AreaRule,
  buildWorkEvidence,
  type FileLineStat,
} from "./dashboard-work-evidence.ts";
import type { DependencyHoldRef } from "./dashboard-relay-contract.ts";
import type { LedgerRoundObservation } from "../../skills/drive-pr/scripts/lib/state/ledger-round-evidence.ts";
import {
  broughtNothing,
  unreadNeeds,
  waitingReadFailures,
} from "./line-unread.ts";
import { prNumber, queueOf, text } from "./line-queue.ts";
import { needWorkspace } from "./line-workspace.ts";
import type { MachineConfig } from "./machine-config.ts";
import type { SessionsReport } from "./runtime/port.ts";
import type { FinalParks } from "./park-events.ts";
import { stuckWhy, type UnclaimedClock } from "./stuck-launches.ts";
import type { WorkLinks } from "./work-links.ts";
import type {
  Action,
  DrivenPr,
  Evidence,
  LaunchOutcome,
  NotifyOutcome,
  RepoReport,
  Unplaced,
} from "./types.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";

/** The recent ticks whose longest decides when the timer reads as stopped: a day of the default interval. */
const RECENT_TICKS = 288;

/** What one repository's tick read beside its report. */
export interface RepoLineInput {
  drives: DrivenPr[];
  finalParks?: FinalParks[];
  /** The open pull requests from a complete forge read. */
  open?: number[] | null;
  openBeforeForgeFailure?: number[];
  disputedDrives?: ReadonlySet<number>;
  claimsUnread?: boolean;
  known: Array<{ target: string; title: string; url: string | null }>;
  sessions: SessionsReport;
  /** The repository's configured tracker; `null` when its configuration does not read. */
  tracker?: LineRepo["tracker"];
  /** The repository's visual icon as a bounded base64 `data:` URI; absent when none is found. */
  icon?: string;
  /** What links its open pull requests to its items; `null` when the tick could not tell. */
  links?: WorkLinks | null;
  /** Governed change-area rules loaded from the default branch catalog, when read. */
  areaRules?: readonly AreaRule[] | null;
  /** Governed per-PR changed file line stats, when read. */
  prFiles?: ReadonlyMap<number, readonly FileLineStat[]>;
  /** Governed tracker issue priorities keyed by item key, when read. */
  issuePriorities?: ReadonlyMap<string, string | number | null>;
  /** Confirmed downstream dependency holds released by merging a PR (distinct from serialized `unblocks` and host-local pickup holds). */
  dependencyHolds?: ReadonlyMap<number, readonly DependencyHoldRef[]>;
  /** Governed per-round observations mirrored on drive ledgers, keyed by PR number. */
  prRoundEvidence?: ReadonlyMap<number, readonly LedgerRoundObservation[]>;
}

/** A nudge and a notice as the state database holds them. */
export interface NudgeSeen {
  record: string;
  episode: string;
  at: string;
  delivery: string;
  detail: string;
}

export interface HoldSeen {
  pr: number;
  area: string;
  leader: number;
  since: string;
}

/** What the tick's stored records add, per repository. */
export interface RepoStored {
  nudges: NudgeSeen[];
  holds: HoldSeen[];
  /** When each notice key was delivered. */
  notified: Map<string, string>;
}

export interface LineInput extends LedgerFindings {
  /** The needs of the tick before, whose first sightings a continuing need keeps. */
  previousNeeds?: LineNeed[];
  runId: string;
  startedAt: string;
  finishedAt: string;
  exitStatus: number;
  apply: boolean;
  applyWithheld: string | null;
  plugin: string | null;
  timeZone: string;
  machine: MachineConfig;
  reports: RepoReport[];
  /** By repository path; a repository refused before its reads has none. */
  inputs: Map<string, RepoLineInput>;
  stored: (slug: string) => RepoStored;
  records: ReadRecord[];
  accounts: LineAccount[];
  hostDrivers?: Pick<LineSnapshot, "drivers" | "driversUnread">;
  lastAccount: string | null;
  recentTicksMs: number[];
}

const STEER_NEEDS: ReadonlySet<NeedCause> = new Set([
  "nudge-unanswered",
  "no-allowed-provider",
]);

/** The stage a cause is about. */
function needStage(cause: NeedCause): LineNeed["stage"] {
  if (
    cause === "followup-failed" ||
    cause === "followup-stale" ||
    cause === "release-owed"
  )
    return "followup";
  if (STEER_NEEDS.has(cause)) return "steer";
  if (
    cause === "stalled" ||
    cause === "red-base" ||
    cause === "double-claim" ||
    cause === "pickup-question" ||
    cause === "pickup-ended" ||
    cause === "assigner-cannot-write"
  )
    return "pickup";
  return "rearm";
}

const LAUNCH_ACTIONS: ReadonlySet<string> = new Set<LaunchAction>([
  "rearm",
  "takeover",
  "pickup",
  "followup",
  "steward",
]);

/** The stage a need is about: the launch's own, for a cause about one launch record, else its cause's. */
function stageOfNeed(action: Action & { cause: NeedCause }): LineNeed["stage"] {
  const stage = action.evidence.stage;
  return typeof stage === "string" && LAUNCH_ACTIONS.has(stage)
    ? (stage as LaunchAction)
    : needStage(action.cause);
}

/** Whether a notify action is a need: one that waits on a person and on nothing else. */
export function isNeed(
  action: Action,
): action is Action & { cause: NeedCause } {
  return (
    action.stage === "notify" &&
    action.cause !== undefined &&
    action.cause !== "waiting" &&
    action.cause !== "drifting" &&
    action.cause !== "ready" &&
    action.cause !== "shared-account-quota" &&
    !isFailureCause(action.cause)
  );
}

/** The act the steward proposed for a need, when it names one of the closed list. */
function stewardAct(action: Action): NeedAct | undefined {
  const steward = action.evidence.stewardAct;
  return typeof steward === "string" &&
    (NEED_ACTS as readonly string[]).includes(steward)
    ? (steward as NeedAct)
    : undefined;
}

/** A need's decisions: a park's drive's unanswered parks, else the one its pass or the tick framed (`line-station.ts`). */
function decisionsOf(
  view: RepoView,
  action: Action & { cause: NeedCause },
  pr: number | null,
  stuck: boolean,
): { decisions: LineDecision[]; framed: boolean } {
  if (action.cause === "parked")
    return {
      decisions: stuck ? [] : (view.drive(pr)?.waiting ?? []).map(decisionOf),
      framed: false,
    };
  const station = stationDecision(action, view.station);
  return station === null
    ? { decisions: [], framed: false }
    : { decisions: [station], framed: true };
}

/**
 * A need's open decisions and its act: a framed decision's class names the
 * act; a need with none keeps the act the steward proposed for it, else its
 * cause's, a stuck launch record nobody framed being investigated.
 */
function needDecisions(
  view: RepoView,
  action: Action & { cause: NeedCause },
  pr: number | null,
): Pick<LineNeed, "decisions"> & { act: NonNullable<LineNeed["act"]> } {
  const stuck = text(action.evidence, "stuck") !== null;
  const { decisions, framed } = decisionsOf(view, action, pr, stuck);
  const proposed = stewardAct(action);
  const own = action.cause === "parked" || framed || stuck;
  return {
    decisions,
    act:
      !own && proposed !== undefined
        ? proposed
        : actOfNeed({
            cause: action.cause,
            decisionClass: decisions[0]?.decisionClass ?? null,
            stuck: stuck && !framed,
          }),
  };
}

/** A target's title and link as the tick's reads gave them; each `null` when none did. */
export interface TargetAbout {
  title: string | null;
  url: string | null;
}

/**
 * The title and link of each target one repository's reads named: its
 * drives, the pull requests and items the forge and the tracker listed, and
 * the items the walk could not place. An item no read gave a link takes one
 * worked out from another item link of the repository's tracker
 * (`shared/item-links.ts`); a pull request takes the forge's address.
 */
export function aboutTargets(
  slug: string,
  input: RepoLineInput | undefined,
  unplaced: ReadonlyArray<Unplaced>,
): (target: string, evidence?: Evidence) => TargetAbout {
  const known = new Map<string, { title: string | null; url: string | null }>([
    ...unplaced
      .filter((u) => u.title !== undefined || u.url != null)
      .map(
        (u) =>
          [u.target, { title: u.title ?? null, url: u.url ?? null }] as const,
      ),
    ...(input?.drives ?? []).map(
      (d) => [`PR #${d.number}`, { title: d.title, url: d.url }] as const,
    ),
    ...(input?.known ?? []).map(
      (k) => [k.target, { title: k.title, url: k.url }] as const,
    ),
  ]);
  const bases = itemBases(
    [...known].map(([target, k]) => ({ target, url: k.url })),
  );
  return (target, evidence = {}) => {
    const kept = known.get(target);
    const title = text(evidence, "title") ?? kept?.title ?? null;
    const read = text(evidence, "url") ?? kept?.url ?? null;
    if (read !== null) return { title, url: read };
    const pr = prNumber(target);
    return {
      title,
      url: pr === null ? itemLinkFrom(bases, target) : pullUrl(slug, pr),
    };
  };
}

/** The lookups one repository's lines share. */
export class RepoView {
  readonly slug: string;
  readonly report: RepoReport;
  readonly input: RepoLineInput | undefined;
  readonly stored: RepoStored;
  readonly records: ReadRecord[];
  private readonly about: ReturnType<typeof aboutTargets>;
  private readonly drives: Map<number, DrivenPr>;

  constructor(
    slug: string,
    report: RepoReport,
    input: RepoLineInput | undefined,
    stored: RepoStored,
    records: ReadRecord[],
  ) {
    this.slug = slug;
    this.report = report;
    this.input = input;
    this.stored = stored;
    this.records = records;
    this.about = aboutTargets(slug, input, report.unplaced);
    this.drives = new Map((input?.drives ?? []).map((d) => [d.number, d]));
  }

  drive(pr: number | null): DrivenPr | undefined {
    return pr === null ? undefined : this.drives.get(pr);
  }

  /** What a need's framed decision reads beside its action (`line-station.ts`). */
  get station(): StationContext {
    return stationContextOf(this.slug, this.input);
  }

  title(target: string, evidence: Evidence = {}): string | null {
    return this.about(target, evidence).title;
  }

  url(target: string, evidence: Evidence = {}): string | null {
    return this.about(target, evidence).url;
  }

  /**
   * What a row is linked to: a pull request's items, an item's open pull
   * requests. Nothing when the tick could not tell, or for a pull request
   * its read of the open ones did not hold (a merged one).
   */
  linksOf(pr: number | null, item: string | null): { links?: LineLinks } {
    const links = this.input?.links;
    if (links == null) return {};
    if (pr !== null) {
      const keys = links.itemsOf(pr);
      return keys === null
        ? {}
        : {
            links: {
              items: keys.map((key) => ({ key, url: this.url(key) })),
              prs: [],
            },
          };
    }
    if (item === null) return {};
    const prs = links.prsOf(item);
    return prs === null ? {} : { links: { items: [], prs } };
  }

  launchOf(target: string): LaunchOutcome | undefined {
    return this.report.launches.find((l) => l.target === target);
  }

  workspacesHolding(item: string): string[] {
    const { sessions } = this.input ?? {};
    return sessions?.ok === true
      ? sessions.workspaces
          .filter((w) => w.items.includes(item) && w.agents.length > 0)
          .map((w) => w.path)
      : [];
  }
}

/** When the previous tick's line first showed this need, so a need that carries on keeps its age. */
function firstSeen(
  previous: LineNeed[],
  repo: string,
  target: string,
  cause: string,
): string | undefined {
  return previous.find(
    (n) => n.repo === repo && n.target === target && n.cause === cause,
  )?.since;
}

/** A need that carries on keeps its age, a group of releases through any item it held: the item it is answered on moves as versions are tagged. */
function sightedSince(
  previous: LineNeed[],
  repo: string,
  action: { target: string; cause: string; evidence: Evidence },
  nowIso: string,
): string {
  const held = new Set([action.target, ...groupItems(action.evidence)]);
  const seen = previous
    .filter(
      (n) =>
        n.repo === repo &&
        n.cause === action.cause &&
        [n.target, ...(n.covers ?? [])].some((target) => held.has(target)),
    )
    .map((n) => n.since)
    .sort((a, b) => a.localeCompare(b));
  return seen[0] ?? nowIso;
}

/** The one outcome a need shows when several channels answered for its key: one that delivered, else the failure, else the wait. */
function aggregateNotification(
  outcomes: NotifyOutcome[],
): NotifyOutcome | undefined {
  for (const kind of ["sent", "already", "lost", "waits"] as const) {
    const found = outcomes.find((n) => n.outcome === kind);
    if (found !== undefined) return found;
  }
  return outcomes[0];
}

/** What the need's run concluded, from its closing report; nothing when it left none. */
function concludedOf(action: Action): { concluded?: string } {
  const concluded = text(action.evidence, "concluded");
  return concluded === null ? {} : { concluded };
}

function coveredItems(evidence: Evidence): Pick<LineNeed, "covers"> {
  const covers = groupItems(evidence);
  return covers.length === 0 ? {} : { covers };
}

/** How the need's notice went out; nothing when it has none. */
function notifiedOf(
  notification: ReturnType<typeof aggregateNotification>,
  at: string | undefined,
): LineNeed["notified"] {
  if (notification === undefined) return null;
  return {
    at: at ?? null,
    outcome: notification.outcome,
    workspace: notification.workspace,
    ...(notification.outcome === "waits" || notification.outcome === "lost"
      ? { detail: notification.detail }
      : {}),
  };
}

/** The workspaces a need names: every holder of a double claim, else the one a stuck or blocked need runs in. */
function workspacesOf(view: RepoView, action: Action): string[] {
  if (action.cause === "double-claim")
    return view.workspacesHolding(action.target);
  const stuck =
    text(action.evidence, "stuck") !== null ||
    text(action.evidence, "blocked") !== null;
  return stuck && action.workspace !== undefined ? [action.workspace] : [];
}

/** When the hold on the need's drive began, where the dispatcher recorded one. */
function heldSinceOf(action: Action): { heldSince?: string } {
  const heldSince = text(action.evidence, "heldSince");
  return heldSince === null ? {} : { heldSince };
}

function needOf(
  view: RepoView,
  action: Action & { cause: NeedCause },
  nowIso: string,
  previous: LineNeed[],
): LineNeed {
  const pr = prNumber(action.target);
  const item =
    pr === null && action.cause !== "no-allowed-provider"
      ? action.target
      : null;
  const { act, decisions } = needDecisions(view, action, pr);
  const notification = aggregateNotification(
    view.report.notifications.filter((n) => n.key === action.notice?.key),
  );
  const at =
    action.notice === undefined
      ? undefined
      : view.stored.notified.get(action.notice.key);
  return withNeedInboxMetadata({
    cause: action.cause,
    act,
    stage: stageOfNeed(action),
    repo: view.slug,
    target: action.target,
    pr,
    item,
    url: view.url(action.target, action.evidence),
    title: view.title(action.target, action.evidence),
    ...view.linksOf(pr, item),
    workspace: needWorkspace(
      view.report,
      action.target,
      needStage(action.cause),
      view.input?.sessions,
      view.records,
      action,
    ),
    since:
      text(action.evidence, "heldSince") ??
      text(action.evidence, "heartbeat") ??
      text(action.evidence, "idleSince") ??
      at ??
      sightedSince(previous, view.slug, action, nowIso),
    reason: action.reason,
    question:
      text(action.evidence, "stewardAsk") ?? text(action.evidence, "question"),
    ...concludedOf(action),
    decisions,
    notified: notifiedOf(notification, at),
    workspaces: workspacesOf(view, action),
    stuckRecord:
      text(action.evidence, "stuck") === null
        ? null
        : text(action.evidence, "record"),
    ...coveredItems(action.evidence),
    ...heldSinceOf(action),
  });
}

function needsOf(
  view: RepoView,
  nowIso: string,
  previous: LineNeed[],
): LineNeed[] {
  const planned = view.report.actions
    .filter(isNeed)
    .map((action) => needOf(view, action, nowIso, previous));
  const refused = view.report.unplaced.flatMap((u): LineNeed[] => {
    const cause = unplacedNeedCause(u);
    if (cause === null) return [];
    return [
      {
        cause,
        act: actOfNeed({ cause }),
        stage: "pickup",
        repo: view.slug,
        target: u.target,
        pr: null,
        item: u.target,
        url: view.url(u.target),
        title: view.title(u.target),
        ...view.linksOf(null, u.target),
        workspace: needWorkspace(
          view.report,
          u.target,
          "pickup",
          view.input?.sessions,
          view.records,
        ),
        since: firstSeen(previous, view.slug, u.target, cause) ?? nowIso,
        reason: u.reason,
        question: null,
        decisions: [],
        notified: null,
        workspaces: [],
      },
    ];
  });
  const current = [...planned, ...refused];
  return [
    ...current,
    ...unreadNeeds(view.report, view.input, previous, current),
  ];
}

function repositoryStartPolicy(
  priorities: RepoReport["priorities"],
): Pick<LineRepo, "prioritiesStartPolicy"> {
  return priorities === undefined || "failed" in priorities
    ? {}
    : { prioritiesStartPolicy: priorities.policy };
}

function repoOf(
  report: RepoReport,
  machine: MachineConfig,
  input: RepoLineInput | undefined,
): LineRepo {
  const entry = machine.repositories.find((r) => r.path === report.path);
  return {
    slug: report.slug,
    path: report.path,
    stages: entry?.stages ?? [],
    ...repositoryStartPolicy(report.priorities),
    ...(input?.icon === undefined ? {} : { icon: input.icon }),
    ...(input?.tracker === undefined ? {} : { tracker: input.tracker }),
    refused: report.refused,
    ...(report.refused === null || report.refusedStep === undefined
      ? {}
      : {
          refusal: {
            step: report.refusedStep,
            ...(report.refusedBy === undefined
              ? {}
              : { failure: report.refusedBy }),
          },
        }),
    ...(broughtNothing(report) ? { unobserved: true as const } : {}),
    failedReads: report.records
      .filter((r) => !r.ok)
      .map((r) => ({
        record: r.record,
        source: r.source,
        detail: r.detail,
        ...(r.shadow === true
          ? {
              shadow: true as const,
              ...(r.pr === undefined ? {} : { pr: r.pr }),
            }
          : {}),
      })),
    ...waitingReadFailures(report, input),
    notes: [
      ...report.records
        .filter((r) => r.ok && r.record === "tracker")
        .map((r) => r.detail),
      ...stewardNote(report.steward),
    ],
    ...boardUnread(report),
    ...shadowMerges(report),
    ...mergeRefusals(report),
  };
}

/** What a delegated merge policy in shadow mode decided this tick; its failed reads stay among the failed reads. */
function shadowMerges(report: RepoReport): Pick<LineRepo, "shadowMerges"> {
  const shadow = report.records
    .filter((r) => r.shadow === true && r.ok)
    .map((r) => ({
      detail: r.detail,
      ...(r.pr === undefined ? {} : { pr: r.pr }),
    }));
  return shadow.length === 0 ? {} : { shadowMerges: shadow };
}

/** What a real delegated merge policy refused after reading its evidence; failed reads remain among the failed reads. */
function mergeRefusals(report: RepoReport): Pick<LineRepo, "mergeRefusals"> {
  const refusals = report.records
    .filter((r) => r.mergeRefusal === true)
    .map((r) => ({
      detail: r.detail,
      ...(r.pr === undefined ? {} : { pr: r.pr }),
    }));
  return refusals.length === 0 ? {} : { mergeRefusals: refusals };
}

/** Whether the steward started on the judgment backlog this tick, and if not, why. */
function stewardNote(steward: RepoReport["steward"]): string[] {
  if (steward?.trigger === undefined) return [];
  return [
    steward.trigger === "started"
      ? `steward ${steward.status}`
      : `steward not started: ${steward.status}`,
  ];
}

function reasonOf(
  view: RepoView | undefined,
  record: string,
  cause: "drifting" | "waiting",
): string | null {
  const report = view?.report;
  if (report === undefined) return null;
  const notified = report.actions.find(
    (a) => a.cause === cause && a.evidence.record === record,
  );
  if (notified !== undefined) return notified.reason;
  // A stage already notified as waiting is reported as drifting, not notified again.
  return cause === "drifting"
    ? (report.running.find(
        (r) => r.drifting === true && r.evidence.record === record,
      )?.reason ?? null)
    : null;
}

function agentOf(read: ReadRecord, view: RepoView | undefined) {
  const { record } = read;
  const { sessions } = view?.input ?? {};
  if (sessions?.ok !== true || record.agentId === null) return null;
  const agent = sessions.workspaces
    .flatMap((w) => w.agents)
    .find((a) => a.id === record.agentId);
  return agent === undefined
    ? null
    : {
        state: agent.state,
        since: agent.since === null ? null : isoFromMs(agent.since),
      };
}

/** The usage-limit wall an interactive session last met, and the nudge that answered it. */
function wallOf(
  record: ReadRecord["record"],
  view: RepoView | undefined,
): Pick<LineSession, "episode" | "nudge"> {
  const episode = record.episodes?.at(-1);
  if (episode === undefined) return { episode: null, nudge: null };
  const nudge = view?.stored.nudges.find(
    (n) => n.record === record.id && n.episode === episode.observedAt,
  );
  return {
    episode: {
      observedAt: episode.observedAt,
      resetAt: episode.resetAt,
      evidence: episode.evidence,
      last: episode.last,
    },
    nudge:
      nudge === undefined
        ? null
        : { at: nudge.at, delivery: nudge.delivery, detail: nudge.detail },
  };
}

/** What a drive's ledger says of the session: its round and last write. */
function ledgerOf(
  evidence: Evidence,
): Pick<LineSession, "round" | "heartbeat"> {
  const round = evidence.round;
  return {
    round: typeof round === "number" ? round : null,
    heartbeat: text(evidence, "heartbeat"),
  };
}

function sessionEvidenceOf(
  read: ReadRecord,
  view: RepoView | undefined,
  nowIso: string,
  parts: {
    agent: ReturnType<typeof agentOf>;
    ledger: Pick<LineSession, "round" | "heartbeat">;
    drifting: string | null;
    waiting: string | null;
  },
): LineSession["workEvidence"] {
  const { record } = read;
  const pr = record.pr;
  const drive = view?.drive(pr);
  const ledgerRounds =
    pr === null ? undefined : view?.input?.prRoundEvidence?.get(pr);
  const files = pr === null ? undefined : view?.input?.prFiles?.get(pr);
  const areaRules = view?.input?.areaRules;
  return buildWorkEvidence({
    currentRound: parts.ledger.round,
    currentHead: drive?.head ?? null,
    ...(ledgerRounds === undefined ? {} : { ledgerRounds }),
    samples: record.samples ?? [],
    observedAt: parts.ledger.heartbeat ?? nowIso,
    ...(drive?.readFailed === true ? { ledgerUnread: drive.why } : {}),
    createdAt: record.createdAt,
    heartbeat: parts.ledger.heartbeat,
    nowIso,
    waiting: parts.waiting,
    drifting: parts.drifting,
    agentState: parts.agent?.state ?? null,
    agentSince: parts.agent?.since ?? null,
    ...(record.episodes === undefined ? {} : { episodes: record.episodes }),
    ...(files === undefined ? {} : { files }),
    ...(areaRules === undefined ? {} : { areaRules }),
  });
}

function sessionOf(
  read: ReadRecord,
  view: RepoView | undefined,
  clock: UnclaimedClock | undefined,
  nowIso: string,
): LineSession | null {
  const { record, state } = read;
  if (
    state.kind !== "pending" &&
    state.kind !== "alive" &&
    state.kind !== "unknown"
  )
    return null;
  const target = targetOf(record);
  const drive = view?.drive(record.pr);
  const evidence = drive?.evidence ?? {};
  const agent = agentOf(read, view);
  const ledger = ledgerOf(evidence);
  const drifting = reasonOf(view, record.id, "drifting");
  const waiting = reasonOf(view, record.id, "waiting");
  const workEvidence = sessionEvidenceOf(read, view, nowIso, {
    agent,
    ledger,
    drifting,
    waiting,
  });
  return {
    record: record.id,
    account: record.account,
    vendor: record.vendor,
    repo: record.repo,
    stage: record.action,
    target,
    pr: record.pr,
    item: record.item,
    url:
      view?.url(target, evidence) ??
      (record.pr === null ? null : pullUrl(record.repo, record.pr)),
    title: view?.title(target) ?? null,
    ...view?.linksOf(record.pr, record.item),
    createdAt: record.createdAt,
    launch: state.kind,
    launchReason: state.kind === "unknown" ? state.reason : null,
    stuck: stuckWhy(read, clock),
    agent,
    ...ledger,
    samples: record.samples ?? [],
    passTimeoutSec: record.passTimeoutSec ?? null,
    workspace: record.workspace?.path ?? null,
    replaces: record.replaces,
    ...wallOf(record, view),
    drifting,
    waiting,
    ...(workEvidence === undefined ? {} : { workEvidence }),
  };
}

function localSettingsNeeds(input: LineInput): LineNeed[] {
  const reason = input.machine.localProblem;
  if (reason === undefined) return [];
  const cause = "dispatch-local-settings";
  const known = input.previousNeeds?.find((need) => need.cause === cause);
  return [
    {
      cause,
      act: "Investigate",
      stage: "steer",
      repo: "host",
      target: cause,
      title: "Host-local dispatch settings are invalid",
      reason,
      since: known?.since ?? input.finishedAt,
      pr: null,
      item: null,
      url: null,
      workspaces: [],
      decisions: [],
      notified: null,
    },
  ];
}

export function buildLine(input: LineInput): LineSnapshot {
  const views = input.reports.flatMap((report) =>
    report.slug === null
      ? []
      : [
          new RepoView(
            report.slug,
            report,
            input.inputs.get(report.path),
            input.stored(report.slug),
            input.records,
          ),
        ],
  );
  const bySlug = new Map(views.map((v) => [v.slug, v]));
  const tookMs = Math.max(
    0,
    parseMs(input.finishedAt) - parseMs(input.startedAt),
  );
  const recentTicksMs = [...input.recentTicksMs, tookMs].slice(-RECENT_TICKS);
  const readyContextByRepo = new Map<string, ReadyEvidenceContext>();
  for (const view of views)
    readyContextByRepo.set(
      view.slug,
      readyEvidenceContext(
        view.input,
        view.report.board?.cards,
        input.finishedAt,
      ),
    );
  const linkedReady = readyOf(input.reports).map((r) => ({
    ...r,
    ...bySlug.get(r.repo)?.linksOf(r.pr, null),
  }));
  const line: LineSnapshot = {
    version: 1,
    runId: input.runId,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    exitStatus: input.exitStatus,
    apply: input.apply,
    applyWithheld: input.applyWithheld,
    ...(input.machine.localSources === undefined
      ? {}
      : { localSources: input.machine.localSources }),
    ...(input.machine.localValues === undefined
      ? {}
      : { localValues: input.machine.localValues }),
    intervalMs: input.machine.intervalMs,
    longestTickMs: Math.max(...recentTicksMs),
    recentTicksMs,
    plugin: input.plugin,
    timeZone: input.timeZone,
    accounts: input.accounts,
    ...input.hostDrivers,
    lastAccount: input.lastAccount,
    sessions: input.records
      .filter((r) => holds(r.state))
      .map((r) => {
        const view = bySlug.get(r.record.repo);
        const sessions = view?.input?.sessions;
        return sessionOf(
          r,
          view,
          sessions === undefined
            ? undefined
            : {
                nowMs: parseMs(input.startedAt),
                unclaimedAfterMs: input.machine.unclaimedAfterMs,
                sessions,
              },
          input.finishedAt,
        );
      })
      .filter((s): s is LineSession => s !== null),
    needs: [
      ...outboundNeeds(input, input.previousNeeds ?? [], input.finishedAt),
      ...localSettingsNeeds(input),
      ...views.flatMap((v) =>
        needsOf(v, input.finishedAt, input.previousNeeds ?? []),
      ),
      // An account's held tracker stages are one need of the host's, whatever repositories it holds.
      ...preflightNeeds(
        input.reports,
        input.previousNeeds ?? [],
        input.finishedAt,
      ),
    ],
    answeredHolds: views.flatMap((view) =>
      view.report.quiet
        .filter((entry) => entry.class === "answered-hold")
        .map(({ target, why, hidden }) => ({
          repo: view.slug,
          target,
          why,
          ...(hidden === undefined || !isNeed(hidden.action)
            ? {}
            : {
                need: needOf(
                  view,
                  hidden.action,
                  input.finishedAt,
                  input.previousNeeds ?? [],
                ),
                heldBy: hidden.heldBy,
              }),
        })),
    ),
    carried: input.reports.flatMap((r) =>
      r.slug === null
        ? []
        : r.quiet.flatMap((q) =>
            q.class === "claimed-carried" && q.carried !== undefined
              ? [
                  {
                    repo: r.slug as string,
                    target: q.target,
                    pr: q.carried.pr,
                    url: q.carried.url,
                    drive: storedDrive(q.carried.drive),
                    why: q.why,
                  },
                ]
              : [],
          ),
    ),
    queue: views.flatMap(queueOf),
    ready: withReadyMergeEvidence(linkedReady, readyContextByRepo),
    repos: input.reports.map((r) =>
      repoOf(r, input.machine, input.inputs.get(r.path)),
    ),
  };
  return { ...line, summary: summarizeLine(line) };
}
