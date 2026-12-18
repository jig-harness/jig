/**
 * The steps the tick takes on a person's answer to a need's decision
 * (`station-answers.ts`), each reading again, just before it acts, the
 * facts that make it safe, and refusing with why when one no longer holds:
 *
 * | Step | Checks first | Does |
 * | --- | --- | --- |
 * | run a follow-up again | the `followup` stage is on; no hold label; the earliest trusted marker is still the one the need names, this host's tick's, not marked done; no session holds the pull request | deletes that marker, so a later tick starts the follow-up again |
 * | start a follow-up despite a workspace's unreportable terminals | the `followup` stage is on; no hold label; no trusted marker carries an end | records the waiver for that pull request and workspace, so a later tick reads its unreportable terminals as settled and starts the follow-up under its usual checks |
 * | record a follow-up done | the same | marks that marker done where it stands, as a follow-up run by hand leaves it |
 * | release a pickup's claim | the `pickup` stage is on; the tracker reads; no session holds the item; the line knows of no open pull request that carries it | moves the item to the first state a pickup starts from |
 * | continue a whole-batch question | the `pickup` stage is on; the tracker reads; the item is the anchor of the ended batch's question that names no member, and an open pull request or its `pr_open` state carries it; a member is left that the pass never claimed, the record still holds, no session holds and the tracker reads unclaimed (no later pickup took it) | releases those members in the launch record, leaving the anchor claimed, for the next pickup of one of them to be handed the answer |
 * | detach a checkout | it is idle: clean, every commit on the remote, no drive or process in it (`shared/idle-holder.ts`) | detaches it at its commit, as an open does an idle holder |
 * | re-arm a drive | the `rearm` stage is on; the dispatch labels are on; no hold label | adds the rearm label, a person's command the tick then carries out |
 * | clear a launch record | it is pending and its launch cannot be retried, or its state is unknown with every process judged, none running, no session joined to its target and no account wall resting on it | removes it, as `jig dispatch clear` does |
 */
import { verifyGitHubListing } from "../../shared/trusted-authors.ts";
import { checkedCoordinationListing } from "./tick-comments.ts";
import {
  CANONICAL_STATES,
  type CanonicalState,
  type Issue,
  type Tracker,
  type TrackerUser,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { treeDrivers } from "../../skills/drive-pr/scripts/lib/state/tree-drivers.ts";
import { conversationOf } from "../../skills/drive-pr/scripts/lib/driver/park-answers.ts";
import { orcaCommandOrInstalled } from "../../shared/orca.ts";
import {
  BusyHolderError,
  releaseHiddenHolder,
} from "../../shared/orca-workspace/holder.ts";
import { type OpenPort, orcaAnswer } from "../../shared/orca-workspace/port.ts";
import { localContext, withLimit } from "../../shared/orca-workspace/runner.ts";
import { supervisedHook } from "../../shared/orca-workspace/supervised-hook.ts";
import { listCommentsKept } from "../../shared/records/comment-pages.ts";
import type { ClaimTarget } from "../../shared/records/forge-claims.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { stateRoot } from "../receipts.ts";
import { readMarkers } from "./followup-marker.ts";
import { recordTerminalWaiver } from "./followup-waivers.ts";
import { baseHeads } from "./sources/base-heads.ts";
import { stationRearmRefusal } from "./sources/ledgers.ts";
import { editLabels, openPullRequest, pullRequestLabels } from "./forge.ts";
import {
  OWNER_EFFECT_MS,
  OWNER_WAIT,
  type OwnerPermit,
  runOwnerEffect,
} from "./owner-effects.ts";
import { holding } from "./holding.ts";
import { commandLabel, hasCommand } from "./labels.ts";
import { releaseNamedSiblings, wholeBatchQuestion } from "./batch-question.ts";
import { holdsItem, pickupItems } from "./launch-pickups.ts";
import { pickupClaimed } from "./actions/pickup-hold.ts";
import {
  holds,
  inspectRow,
  type LaunchRecord,
  type ReadRecord,
  readEnded,
  readLaunches,
  removeRecordIf,
  writeRecord,
} from "./launches.ts";
import { type TickBound, within } from "./sources/bounded.ts";
import { rerunReleaseGates } from "./release-gates.ts";
import { recordReleasesTaken } from "./release-needs.ts";
import { snapshotFromListing } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { type RearmStop, writeRearmBinding } from "./rearm-binding.ts";
import { writeCommandLabel } from "./requests.ts";
import type { SessionsReport, Workspace } from "./runtime/port.ts";
import type { SharedContext } from "./shared-launches.ts";
import type {
  BatchContinuation,
  StationPorts,
  StepFailure,
} from "./station-answers.ts";
import { clearBlock } from "./stranded-holds.ts";
import { joinedTo, retryable } from "./stuck-launches.ts";
import { readTrackerAnswers } from "./tracker-answers.ts";
import { failureText } from "../../shared/failure-text.ts";
import type { DispatchSection, RepoTarget } from "./types.ts";
import type { WorkLinks } from "../../skills/followup/scripts/lib/work-links.ts";
import { giveBackLaunch } from "./provider-spend.ts";
import { currentIso, currentMs } from "../../shared/time.ts";

/** The longest one step's git checks run. */
const STEP_LIMIT_MS = 60_000;

const refused = (reason: string) => failed("refused", reason);

/** What the ports read and write through, for one repository's tick. */
export interface StationInputs {
  ownerPermit?: OwnerPermit | undefined;
  repo: RepoTarget;
  /** The stages the machine file switches on for the repository. */
  enabled: ReadonlySet<string>;
  section: DispatchSection;
  shared: SharedContext;
  login: string | null;
  tracker: Tracker | null;
  trackerView?: import("./sources/served-reads.ts").ServedView | undefined;
  issueRepository: string | null;
  links: WorkLinks | null | undefined;
  sessions: () => Promise<SessionsReport>;
  root?: string;
  bound?: TickBound | undefined;
  /** What every repository's release re-runs spend together; made when the first is asked for, the tick's `bound` when it has a deadline. */
  rerunBound?: (() => TickBound | undefined) | undefined;
  /** The prefix of the repository's release tags; a release recorded by its bare version is read on the forge as the prefixed tag. */
  tagPrefix?: string | undefined;
}

/** Why a stage the step belongs to is off; `null` when it is on. */
function stageOff(inputs: StationInputs, stage: string): string | null {
  return inputs.enabled.has(stage)
    ? null
    : `the ${stage} stage is off for ${inputs.repo.slug} on this host`;
}

/** Why the pull request's labels stop the step: a person's hold label, or labels that do not read; `null` when nothing does. */
async function heldBy(
  inputs: StationInputs,
  pr: number,
): Promise<string | null> {
  const labels = inputs.section.labels;
  if (!labels.enabled) return null;
  const read = await pullRequestLabels(inputs.repo.slug, pr);
  if (!read.ok)
    return `the labels of PR #${pr} do not read: ${read.failure.reason}`;
  return hasCommand(labels, read.value, "hold")
    ? `a person's hold label is on PR #${pr}`
    : null;
}

/** Why a session holding the work stops the step; `null` when none does. */
async function sessionHolds(
  inputs: StationInputs,
  joined: (w: Workspace) => boolean,
  what: string,
): Promise<string | null> {
  const held = holding(await inputs.sessions(), joined);
  if (held.kind === "free") return null;
  return held.kind === "unknown"
    ? `whether a session holds ${what} cannot be told: ${held.reason}`
    : `a session holds ${what}`;
}

/** Why the follow-up's marker no longer stands as the need read it; `null` when it does. */
async function markerMoved(
  inputs: StationInputs,
  pr: number,
  marker: number,
): Promise<string | null> {
  const markers = await readMarkers(
    inputs.shared.records,
    inputs.repo.slug,
    pr,
  );
  if (!Array.isArray(markers))
    return `the follow-up markers of PR #${pr} do not read: ${markers.unreadable}`;
  const [first] = markers.filter((m) => m.trusted).sort((a, b) => a.id - b.id);
  if (first?.id !== marker)
    return `marker comment ${marker} no longer claims the follow-up of PR #${pr}`;
  if (first.run.kind !== "tick")
    return `marker comment ${marker} is not the tick's`;
  if (first.run.host !== undefined && first.run.host !== inputs.shared.host)
    return `marker comment ${marker} is host ${first.run.host}'s, which settles its own follow-up`;
  return first.run.outcome === "done"
    ? `marker comment ${marker} is marked done`
    : null;
}

/** Every check a follow-up step makes before it touches the marker. */
async function followupFault(
  inputs: StationInputs,
  pr: number,
  marker: number,
): Promise<string | null> {
  return (
    stageOff(inputs, "followup") ??
    (await heldBy(inputs, pr)) ??
    (await markerMoved(inputs, pr, marker)) ??
    (await sessionHolds(inputs, (w) => w.prs.includes(pr), `PR #${pr}`))
  );
}

async function release(
  inputs: StationInputs,
  pr: number,
  marker: number,
): Promise<Outcome<void, StepFailure>> {
  const permit = inputs.ownerPermit;
  const released = await runOwnerEffect(permit, "board", () =>
    inputs.shared.records.release(
      { repo: inputs.repo.slug, pr },
      marker,
      permit === undefined
        ? undefined
        : { timeoutSec: OWNER_EFFECT_MS / 1_000 },
    ),
  );
  if (released === undefined) return failed("waiting", OWNER_WAIT);
  return released.ok
    ? ok(undefined)
    : refused(
        `marker comment ${marker} could not be deleted: ${released.failure.reason}`,
      );
}

/** The marker deleted once every check a follow-up step makes holds, or why it was not. */
async function checkedRelease(
  inputs: StationInputs,
  pr: number,
  marker: number,
): Promise<Outcome<void, StepFailure>> {
  const fault = await followupFault(inputs, pr, marker);
  return fault === null ? release(inputs, pr, marker) : refused(fault);
}

async function rerunFollowup(
  inputs: StationInputs,
  pr: number,
  marker: number,
): Promise<Outcome<string, StepFailure>> {
  const released = await checkedRelease(inputs, pr, marker);
  return released.ok
    ? ok(
        `deleted marker comment ${marker}; a later tick starts the follow-up of PR #${pr} again`,
      )
    : released;
}

/** The checks a waiver of a follow-up's unreportable terminals makes before it is recorded: the stage is on and no hold label stands. */
async function startFollowup(
  inputs: StationInputs,
  pr: number,
  workspace: string,
  by: string,
): Promise<Outcome<string, "refused">> {
  const fault = stageOff(inputs, "followup") ?? (await heldBy(inputs, pr));
  if (fault !== null) return refused(fault);
  const claims = await inputs.shared.records.list(
    { repo: inputs.repo.slug, pr },
    "followup",
  );
  if (!claims.ok)
    return refused(
      `the follow-up markers of PR #${pr} do not read: ${claims.failure.reason}`,
    );
  if (
    claims.value.some(
      (c) => c.trusted && c.says.ok && c.says.value.end !== null,
    )
  )
    return refused(`the follow-up of PR #${pr} has ended already`);
  const recorded = recordTerminalWaiver(
    inputs.repo.slug,
    pr,
    workspace,
    by,
    inputs.root,
  );
  return recorded.ok
    ? ok(
        `settled the terminals in ${workspace} for the follow-up of PR #${pr}; a later tick starts it under its usual checks`,
      )
    : refused(recorded.failure.reason);
}

async function doneFollowup(
  inputs: StationInputs,
  pr: number,
  marker: number,
): Promise<Outcome<string, StepFailure>> {
  const fault = await followupFault(inputs, pr, marker);
  if (fault !== null) return refused(fault);
  const permit = inputs.ownerPermit;
  // The marker is marked done where it stands, so it blocks a new run throughout and is never missing between steps.
  const ended = await inputs.shared.records.end(
    { repo: inputs.repo.slug, pr },
    "followup",
    marker,
    {
      state: "ended",
      at: currentIso(),
      exit: null,
      outcome: "done",
    },
    undefined,
    permit === undefined
      ? undefined
      : {
          timeoutSec: OWNER_EFFECT_MS / 1_000,
          beforeWrite: async () =>
            (await permit("board"))
              ? ok(undefined)
              : failed("admission-refused", OWNER_WAIT),
        },
  );
  if (!ended.ok && ended.failure.code === "admission-refused")
    return failed("waiting", OWNER_WAIT);
  return ended.ok
    ? ok(`marked marker comment ${marker} of PR #${pr} done`)
    : refused(
        `marker comment ${marker} could not be marked done and stands as it was: ${ended.failure.reason}`,
      );
}

/** The state a pickup starts from, as the tracker names it; `null` when the section names none the tracker knows. */
export function startState(section: DispatchSection): CanonicalState | null {
  const first = section.states[0];
  return (CANONICAL_STATES as readonly string[]).includes(first ?? "")
    ? (first as CanonicalState)
    : null;
}

/** Mark the ended pickup record `id` released, so the item is launched again; why it could not be, or `null`. */
export function releaseRecord(
  inputs: Pick<StationInputs, "repo" | "root">,
  item: string,
  id: string,
  whole = true,
  releaseSiblings = true,
): string | null {
  const root = inputs.root ?? stateRoot();
  const ended = readEnded(id, root);
  if (ended === null) return `launch record ${id} is not an ended record`;
  const { record } = ended;
  if (record.action !== "pickup" || record.repo !== inputs.repo.slug)
    return `launch record ${id} is not a pickup of ${inputs.repo.slug}`;
  const members: string[] = record.batchItems?.map((i) => i.key) ?? [
    record.item ?? "",
  ];
  if (!members.includes(item))
    return `launch record ${id} is not a pickup of ${item}`;
  if (!holdsItem(record, item)) return null;
  // The last named member releases the siblings waiting on the question.
  // A whole-batch anchor still releases only the siblings its pass never claimed.
  const settled =
    whole && wholeBatchQuestion(ended) && item === record.item
      ? members.filter((m) => m === item || !pickupClaimed(record, m))
      : releaseSiblings
        ? releaseNamedSiblings(ended, [item])
        : [item];
  const released = [...new Set([...(record.releasedItems ?? []), ...settled])];
  record.releasedItems = released;
  if (members.every((m) => released.includes(m))) record.released = true;
  writeRecord(record, root);
  return null;
}

/** What keeps an item's claim in place of a session (an open pull request, or its `pr_open` state), or why that cannot be told. */
type Carriage =
  | { kind: "carried"; reason: string; by: string }
  | { kind: "unreadable"; reason: string }
  | null;

/** Whether an open pull request carries `item`; an unreadable link is never carriage. */
function carryFault(inputs: StationInputs, item: string): Carriage {
  const carried = inputs.links?.prsOf(item);
  if (carried === undefined || carried === null)
    return {
      kind: "unreadable",
      reason: `whether an open pull request carries ${item} cannot be told this tick`,
    };
  if (carried.length === 0) return null;
  const by = `open pull request ${carried.map((p) => `#${p.number}`).join(", ")}`;
  return { kind: "carried", reason: `${by} carries ${item}`, by };
}

/** Whether `issue` rests in the repository's `pr_open` state, read as the tick reads it (`stalled-pr.ts`). */
function prOpenCarriage(tracker: Tracker, issue: Issue): Carriage {
  const prOpen = tracker.stateName("pr_open", issue.nativeType ?? null)?.trim();
  if (!prOpen || prOpen.toLowerCase() !== issue.state.name.trim().toLowerCase())
    return null;
  const by = `its pr_open state, ${issue.state.name}`;
  return { kind: "carried", reason: `${issue.identifier} rests in ${by}`, by };
}

/** The ended pickup record `id` when `item` anchors its question that names no member; `null` otherwise. */
function wholeBatchOf(
  inputs: StationInputs,
  item: string,
  id: string,
): ReadRecord | null {
  const ended = readEnded(id, inputs.root ?? stateRoot());
  if (ended === null) return null;
  const { record } = ended;
  return record.action === "pickup" &&
    record.repo === inputs.repo.slug &&
    record.item === item &&
    wholeBatchQuestion(ended)
    ? ended
    : null;
}

/** What keeps `issue`'s claim: an open pull request, or, for the anchor of a whole-batch question (`batch`), its `pr_open` state too. */
function carriageOf(
  inputs: StationInputs,
  tracker: Tracker,
  issue: Issue,
  batch: ReadRecord | null,
): Carriage {
  const linked = carryFault(inputs, issue.identifier);
  return linked !== null || batch === null
    ? linked
    : prOpenCarriage(tracker, issue);
}

/** Move `item` to `state`; why the tracker did not, or `null`. */
async function moveTo(
  tracker: Tracker,
  item: string,
  state: CanonicalState,
  ownerPermit: OwnerPermit | undefined,
): Promise<string | null> {
  if (ownerPermit !== undefined && !(await ownerPermit("board")))
    return OWNER_WAIT;
  try {
    await tracker.transition(
      item,
      state,
      AbortSignal.timeout(ownerPermit === undefined ? 60_000 : OWNER_EFFECT_MS),
    );
    return null;
  } catch (error) {
    return `the issue service did not move ${item} to ${state}: ${failureText(error)}`;
  }
}

/** The longest one tracker read of a step waits. */
const READ_LIMIT_MS = 60_000;

/** The state categories of an item nobody has claimed. */
const UNCLAIMED_TYPES: readonly string[] = ["backlog", "unstarted", "triage"];

/** The tracker a pickup step reads through, once its stage is on; why not. */
function pickupTracker(inputs: StationInputs): Outcome<Tracker, "refused"> {
  const off = stageOff(inputs, "pickup");
  if (off !== null) return refused(off);
  return inputs.tracker === null
    ? refused("the issue service did not open this tick")
    : ok(inputs.tracker);
}

/** The tick's sessions listing, held to one read's limit and the tick's bound; why it did not read. */
async function boundedSessions(
  inputs: StationInputs,
): Promise<Outcome<SessionsReport, "refused">> {
  const limit = AbortSignal.timeout(READ_LIMIT_MS);
  const { bound } = inputs;
  const signal =
    bound === undefined ? limit : AbortSignal.any([limit, bound.signal]);
  if (signal.aborted)
    return refused("the sessions were not listed: the tick's deadline passed");
  try {
    return ok(
      await within(inputs.sessions(), {
        deadline: bound?.deadline ?? currentMs() + READ_LIMIT_MS,
        signal,
      }),
    );
  } catch (error) {
    return refused(`the sessions did not list: ${failureText(error)}`);
  }
}

/** `key` read from the tracker, held to one read's limit and the tick's bound; why it did not read. */
async function issueOf(
  inputs: StationInputs,
  tracker: Tracker,
  key: string,
): Promise<Outcome<Issue | null, "refused">> {
  const limit = AbortSignal.timeout(READ_LIMIT_MS);
  const { bound } = inputs;
  const signal =
    bound === undefined ? limit : AbortSignal.any([limit, bound.signal]);
  if (signal.aborted)
    return refused(`${key} was not read: the tick's deadline passed`);
  try {
    const read = await within(tracker.getIssue(key), {
      deadline: bound?.deadline ?? currentMs() + READ_LIMIT_MS,
      signal,
    });
    // The issue keeps the key it was asked by, which the line names the item with.
    return ok(read === null ? null : { ...read, identifier: key });
  } catch (error) {
    return refused(`${key} did not read: ${failureText(error)}`);
  }
}

/** `item` read afresh for a pickup step, still open; why the step cannot act on it. */
async function readItem(
  inputs: StationInputs,
  tracker: Tracker,
  item: string,
): Promise<Outcome<Issue, "refused">> {
  const read = await issueOf(inputs, tracker, item);
  if (!read.ok) return read;
  const current = read.value;
  if (current === null)
    return refused(`${item} is gone from the issue service`);
  if (["completed", "canceled", "duplicate"].includes(current.state.type))
    return refused(
      `${item} is now ${current.state.name}, not a claim to release`,
    );
  return ok(current);
}

/** A whole-batch question's anchor as the release read it, carried; the continuation the same tick asks for goes on from it, so the anchor is read once. */
interface CarriedAnchor {
  tracker: Tracker;
  batch: ReadRecord;
  by: string;
}

/**
 * Why a release leaves `issue` claimed: what carries it cannot be read, or
 * something carries it, which for the anchor of a whole-batch question is
 * `carried`, with what the release read (`keep`), so the answer can be
 * continued on the batch's other members.
 */
function carriedRefusal(
  inputs: StationInputs,
  read: { tracker: Tracker; issue: Issue },
  recordId: string | null,
  keep: (anchor: CarriedAnchor) => void,
): Outcome<never, "refused" | "carried"> | null {
  const batch =
    recordId === null
      ? null
      : wholeBatchOf(inputs, read.issue.identifier, recordId);
  const carriedBy = carriageOf(inputs, read.tracker, read.issue, batch);
  if (carriedBy === null) return null;
  if (carriedBy.kind === "unreadable") return refused(carriedBy.reason);
  const reason = `${carriedBy.reason}, which keeps its claim; its claim is not released`;
  if (batch === null) return refused(reason);
  keep({ tracker: read.tracker, batch, by: carriedBy.by });
  return failed("carried", reason);
}

/** Why a Release offer for an unrecorded claim is no longer safe to apply. */
function changedUnrecordedClaim(
  item: string,
  current: Issue,
  verifiedAt: string | null,
): string | null {
  if (verifiedAt === null || current.updatedAt === verifiedAt) return null;
  return `${item} changed since the line verified the unrecorded claim`;
}

/** What a successful release did, whether the item was already unclaimed. */
function releasedPickupMessage(
  item: string,
  state: string,
  unclaimed: boolean,
): string {
  if (unclaimed)
    return `${item} was not claimed; released its ended launch record, so a later tick picks it up afresh`;
  return `moved ${item} to ${state}; a later tick picks it up afresh`;
}

async function releasePickup(
  inputs: StationInputs,
  item: string,
  recordId: string | null,
  keep: (anchor: CarriedAnchor) => void,
  unrecordedClaimAt: string | null,
): Promise<Outcome<string, "refused" | "carried">> {
  const ready = pickupTracker(inputs);
  if (!ready.ok) return ready;
  const tracker = ready.value;
  const state = startState(inputs.section);
  if (state === null)
    return refused(
      "the repository's dispatch section names no state a pickup starts from",
    );
  const read = await readItem(inputs, tracker, item);
  if (!read.ok) return read;
  const current = read.value;
  const changed = changedUnrecordedClaim(item, current, unrecordedClaimAt);
  if (changed !== null) return refused(changed);
  const carried = carriedRefusal(
    inputs,
    { tracker, issue: current },
    recordId,
    keep,
  );
  if (carried !== null) return carried;
  const held = await sessionHolds(inputs, (w) => w.items.includes(item), item);
  if (held !== null) return refused(held);
  const unclaimed = UNCLAIMED_TYPES.includes(current.state.type);
  const stuck = unclaimed
    ? null
    : await moveTo(tracker, item, state, inputs.ownerPermit);
  if (stuck !== null) return refused(stuck);
  const unreleased =
    recordId === null ? null : releaseRecord(inputs, item, recordId);
  if (unreleased !== null) return refused(`${item} is free, but ${unreleased}`);
  return ok(releasedPickupMessage(item, state, unclaimed));
}

/** The anchor `item` of launch record `id`'s whole-batch question read afresh, carried; why not. */
async function readAnchor(
  inputs: StationInputs,
  item: string,
  id: string,
): Promise<Outcome<CarriedAnchor, "refused">> {
  const ready = pickupTracker(inputs);
  if (!ready.ok) return ready;
  const tracker = ready.value;
  const read = await readItem(inputs, tracker, item);
  if (!read.ok) return read;
  const batch = wholeBatchOf(inputs, item, id);
  if (batch === null)
    return refused(
      `launch record ${id} is not an ended batch pickup whose question, naming no member, ${item} anchors`,
    );
  const carriage = carriageOf(inputs, tracker, read.value, batch);
  if (carriage === null)
    return refused(
      `nothing carries ${item} any longer, so the answer is not continued; answer again to release the batch`,
    );
  return carriage.kind === "unreadable"
    ? refused(carriage.reason)
    : ok({ tracker, batch, by: carriage.by });
}

/**
 * Whether member `key` is still the answer's to act on: no session holds
 * it, and the tracker reads it unclaimed, so no later pickup took it; why,
 * when either cannot be told.
 */
async function stillOpen(
  inputs: StationInputs,
  tracker: Tracker,
  sessions: SessionsReport,
  key: string,
  launched: { launches: readonly ReadRecord[]; except: string },
): Promise<Outcome<"open" | "busy" | "gone", "refused">> {
  const held = holding(sessions, (w) => w.items.includes(key));
  if (held.kind === "unknown")
    return refused(
      `whether a session holds ${key} cannot be told: ${held.reason}`,
    );
  if (held.kind !== "free") return ok("busy");
  // A pickup another record holds, pending or live, has the member although no session shows it yet.
  const taken = launched.launches.some(
    ({ record, state }) =>
      record.id !== launched.except &&
      record.action === "pickup" &&
      record.repo === inputs.repo.slug &&
      pickupItems(record).includes(key) &&
      holdsItem(record, key) &&
      holds(state),
  );
  if (taken) return ok("busy");
  const read = await issueOf(inputs, tracker, key);
  if (!read.ok) return read;
  return ok(
    read.value !== null && UNCLAIMED_TYPES.includes(read.value.state.type)
      ? "open"
      : "gone",
  );
}

/**
 * The members of `record` a continuation acts on: the ones beside its
 * anchor its pass never claimed that the record still holds, waiting on the
 * question, and that are still open (`stillOpen`), each read once.
 */
async function membersLeft(
  inputs: StationInputs,
  tracker: Tracker,
  record: LaunchRecord,
): Promise<Outcome<{ left: string[]; busy: string[] }, "refused">> {
  const never = (record.batchItems ?? [])
    .map((m) => m.key)
    .filter(
      (m) =>
        m !== record.item && !pickupClaimed(record, m) && holdsItem(record, m),
    );
  if (never.length === 0) return ok({ left: [], busy: [] });
  const listed = await boundedSessions(inputs);
  if (!listed.ok) return listed;
  const sessions = listed.value;
  const launches = await readLaunches(inputs.root ?? stateRoot());
  const left: string[] = [];
  const busy: string[] = [];
  for (const m of never) {
    const open = await stillOpen(inputs, tracker, sessions, m, {
      launches: launches.records,
      except: record.id,
    });
    if (!open.ok) return open;
    if (open.value === "open") left.push(m);
    else if (open.value === "busy") busy.push(m);
  }
  return ok({ left, busy });
}

/**
 * Answer the whole-batch question of launch record `id`, whose anchor
 * `item` an open pull request or its `pr_open` state carries: release the
 * members its pass never claimed that are still open, so the next pickup of
 * one of them is handed the answer, and leave the anchor and its claim as
 * they are. `kept` is the anchor as this tick's release read it; without
 * it the anchor is read afresh. A session on the anchor (its pull request's
 * drive) does not stop it, since the anchor is not touched.
 */
async function continueBatch(
  inputs: StationInputs,
  item: string,
  id: string,
  kept: CarriedAnchor | undefined,
): Promise<Outcome<BatchContinuation, StepFailure>> {
  const anchor =
    kept === undefined ? await readAnchor(inputs, item, id) : ok(kept);
  if (!anchor.ok) return anchor;
  const { tracker, batch, by } = anchor.value;
  const left = await membersLeft(inputs, tracker, batch.record);
  if (!left.ok) return left;
  const scope = left.value.left;
  // A member a session or a pending pickup holds now is not released yet, and a partial release would leave it held by this record once it frees, with the answer taken: wait for it.
  if (left.value.busy.length > 0)
    return failed(
      "waiting",
      `${left.value.busy.join(", ")} of launch record ${id} is held by a session or a pending pickup; the answer waits until it is free so every member it holds is released together`,
    );
  if (scope.length === 0)
    return refused(
      `no member is left for the answer to act on: beside ${item}, launch record ${id}'s pass claimed each member, the record released it already, or a session or a later pickup holds it`,
    );
  const { record } = batch;
  record.releasedItems = [
    ...new Set([...(record.releasedItems ?? []), ...scope]),
  ];
  record.continuedItems = [
    ...new Set([...(record.continuedItems ?? []), ...scope]),
  ];
  writeRecord(record, inputs.root ?? stateRoot());
  const named = scope.join(", ");
  return ok({
    detail: `released ${named} from launch record ${id}; ${item} keeps its claim, held by ${by}; the next pickup of ${scope.join(" or ")} is handed the answer, bounded to ${named}`,
    scope,
    anchor: item,
    carriedBy: by,
  });
}

function detachCheckout(
  inputs: StationInputs,
  branch: string,
  path: string,
  stage: string | null,
): Promise<Outcome<string, "refused">> {
  const off = stage === null ? null : stageOff(inputs, stage);
  if (off !== null) return Promise.resolve(refused(off));
  const host = withLimit(
    // The detach's own line goes to the step's outcome, not the tick's log.
    localContext(() => undefined),
    STEP_LIMIT_MS,
  );
  const orca = orcaCommandOrInstalled(process.env);
  const port: OpenPort = {
    host,
    runHook: supervisedHook,
    orcaCall: <T>(args: string[], what: string) =>
      orcaAnswer<T>(host.run([orca, ...args, "--json"]), what),
    where: "",
    drivers: treeDrivers,
  };
  try {
    releaseHiddenHolder(port, inputs.repo.path, branch, path, inputs.repo.slug);
  } catch (error) {
    return Promise.resolve(
      refused(
        error instanceof BusyHolderError
          ? `the checkout at ${path} is still in use: ${error.reasons.join("; ")}`
          : failureText(error),
      ),
    );
  }
  return Promise.resolve(ok(`detached the checkout at ${path} from ${branch}`));
}

async function rearmDrive(
  inputs: StationInputs,
  pr: number,
): Promise<Outcome<string, "refused">> {
  const off = stageOff(inputs, "rearm");
  if (off !== null) return refused(off);
  const labels = inputs.section.labels;
  if (!labels.enabled)
    return refused(
      `${inputs.repo.slug} has its dispatch labels off, so the rearm label cannot carry the re-arm; re-arm the drive by hand`,
    );
  const slug = inputs.repo.slug;
  const target = { repo: slug, number: pr };
  const pull = await openPullRequest(slug, pr, { labels: true });
  if (!pull.ok) return refused(pull.failure.reason);
  if (hasCommand(labels, pull.value.labels, "hold"))
    return refused(`a person's hold label is on PR #${pr}`);
  const label = commandLabel(labels, "rearm");
  if (hasCommand(labels, pull.value.labels, "rearm"))
    return refused(`PR #${pr} already carries ${label}`);
  const comments = await listCommentsKept(target, { timeoutSec: 60 });
  if (!comments.ok) return refused(comments.failure.reason);
  const verified = checkedCoordinationListing(
    slug,
    pr,
    await verifyGitHubListing(slug, comments.value, inputs.login, {
      timeoutSec: 10,
    }),
  );
  if (!verified.ok) return refused(verified.failure.reason);
  const { canonical } = snapshotFromListing(verified.value, inputs.login);
  if (canonical?.parsed.kind !== "ledger")
    return refused(`PR #${pr} has no eligible stopped drive to re-arm`);
  const reason = await stationRearmRefusal(
    canonical.parsed.ledger,
    pull.value,
    baseHeads(slug, (read) => read(), inputs.bound),
  );
  if (reason !== null) return refused(`PR #${pr}: ${reason}`);
  return publishStationRearm(inputs.ownerPermit, inputs.login, target, label, {
    comment: canonical.comment.id,
    generation: canonical.parsed.ledger.generation,
  });
}

/** Publish the stopped drive's binding before signaling it with the label. */
async function publishStationRearm(
  permit: OwnerPermit | undefined,
  login: string | null,
  target: ClaimTarget,
  label: string,
  stop: RearmStop,
): Promise<Outcome<string, "refused">> {
  const timeoutSec = OWNER_EFFECT_MS / 1_000;
  const options =
    permit === undefined ? undefined : { deadline: { timeoutSec } };
  const bound = await runOwnerEffect(permit, "labels", () =>
    writeRearmBinding(target, login, label, stop, options),
  );
  if (bound === undefined) return refused(OWNER_WAIT);
  if (!bound.ok) return bound;
  const edit: Parameters<typeof writeCommandLabel>[4] =
    permit === undefined
      ? undefined
      : (repo, number, add, remove) =>
          editLabels(repo, number, add, remove, timeoutSec);
  const written = await runOwnerEffect(permit, "labels", () =>
    writeCommandLabel(target.repo, target.number, label, true, edit),
  );
  if (written === undefined) return refused(OWNER_WAIT);
  return written.ok
    ? ok(
        `added ${label} to PR #${target.number}; the next tick re-arms its drive`,
      )
    : refused(written.failure.reason);
}

/** The stage whose switch governs clearing a launch record of this action; none for another action. */
function clearStageOf(action: string): "rearm" | "pickup" | "followup" | null {
  // A re-arm or a takeover record is the rearm stage's.
  if (action === "rearm" || action === "takeover") return "rearm";
  return action === "pickup" || action === "followup" ? action : null;
}

/** Why a launch record of unknown process is not cleared: what bars it, or a session that still holds its target. */
async function unknownClearRefusal(
  inputs: StationInputs,
  id: string,
  state: Parameters<typeof clearBlock>[0],
  record: Parameters<typeof joinedTo>[0],
): Promise<string | null> {
  const blocked = clearBlock(state);
  if (blocked !== null) return `launch record ${id}: ${blocked}`;
  return sessionHolds(
    inputs,
    joinedTo(record),
    `the target of launch record ${id}`,
  );
}

async function clearRecord(
  inputs: StationInputs,
  id: string,
): Promise<Outcome<string, "refused">> {
  const root = inputs.root ?? stateRoot();
  const row = await inspectRow(id, root);
  if (row === null) return refused(`launch record ${id} is gone`);
  const { state, record } = row;
  if ((state.kind !== "pending" && state.kind !== "unknown") || record === null)
    return refused(`launch record ${id} is ${state.kind}, not stuck`);
  if (state.kind === "unknown") {
    const barred = await unknownClearRefusal(inputs, id, state, record);
    if (barred !== null) return refused(barred);
  }
  const stage = clearStageOf(record.action);
  const off = stage === null ? null : stageOff(inputs, stage);
  if (off !== null) return refused(off);
  if (state.kind === "pending" && retryable(record))
    return refused(`launch record ${id}'s launch can still be retried`);
  if (!removeRecordIf(id, row, root))
    return refused(`launch record ${id} changed while it was read`);
  // A launch that never started gives its reservation back; one that may have run keeps it.
  if (state.kind === "pending") giveBackLaunch(record);
  return ok(`cleared launch record ${id}`);
}

/** The ports of one repository's tick. */
export function stationPorts(inputs: StationInputs): StationPorts {
  // The tracker's own user, asked once for the tick's every tracker need.
  let me: Promise<TrackerUser> | undefined;
  // A carried whole-batch anchor the release read, for the continuation that follows it.
  const anchors = new Map<string, CarriedAnchor>();
  // A read that failed or was cancelled is asked again by the next need.
  const self = (tracker: Tracker, signal: AbortSignal) => {
    if (me !== undefined) return me;
    const asked = tracker.viewer(signal);
    me = asked;
    asked.catch(() => {
      if (me === asked) me = undefined;
    });
    return asked;
  };
  return {
    self: inputs.login,
    issueRepository: inputs.issueRepository,
    async comments(repo, number) {
      const listed = await listCommentsKept(
        { repo, number },
        { timeoutSec: 60 },
      );
      return listed.ok
        ? ok(
            conversationOf(
              await verifyGitHubListing(repo, listed.value, inputs.login),
            ),
          )
        : listed;
    },
    trackerComments: (item) =>
      readTrackerAnswers(inputs.tracker, item, self, inputs.trackerView),
    rerunReleaseGates: (tag) => {
      const off = inputs.enabled.has("notify")
        ? null
        : stageOff(inputs, "followup");
      return off === null
        ? rerunReleaseGates(
            inputs.repo,
            tag,
            inputs.root,
            inputs.rerunBound?.() ?? inputs.bound,
            inputs.tagPrefix ?? "",
            inputs.ownerPermit,
          )
        : Promise.resolve(refused(off));
    },
    takeReleases: (tags, decision) =>
      recordReleasesTaken(inputs.repo.slug, tags, decision, inputs.root),
    rerunFollowup: (pr, marker) => rerunFollowup(inputs, pr, marker),
    doneFollowup: (pr, marker) => doneFollowup(inputs, pr, marker),
    startFollowup: (pr, workspace, by) =>
      startFollowup(inputs, pr, workspace, by),
    releasePickup: (item, record = null, unrecordedClaimAt = null) =>
      releasePickup(
        inputs,
        item,
        record,
        (anchor) => anchors.set(`${item} ${record}`, anchor),
        unrecordedClaimAt,
      ),
    continueBatch: (item, record) => {
      const kept = anchors.get(`${item} ${record}`);
      anchors.delete(`${item} ${record}`);
      return continueBatch(inputs, item, record, kept);
    },
    detachCheckout: (_target, branch, path, stage = null) =>
      detachCheckout(inputs, branch, path, stage),
    rearmDrive: (pr) => rearmDrive(inputs, pr),
    clearRecord: (record) => clearRecord(inputs, record),
  };
}
