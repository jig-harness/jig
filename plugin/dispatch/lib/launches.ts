/**
 * The `launches` table (`state.ts`) holds one row per session, written before
 * launch so a lost answer still holds the stage and slot. Each column has one writer:
 *
 * - `record`, the tick's: the action, the pull request, the account, the
 *   random token, the workspace, the dispatched mark its workspace carries
 *   and the runtime's answer to each launch;
 * - `claim`, the wrapper's (`run.ts`): the process identity it ran under
 *   (`shared/liveness.ts`: host id and name, boot id, process id and the
 *   process's start time), set by an update that only fills an empty column,
 *   so exactly one wrapper ever claims a record; a headless stage reserves
 *   pending supervisor and child identities, each acknowledged once by its
 *   owner under that launch's token;
 * - `exit`, the wrapper's again: the stage's exit, once it ended; first write
 *   wins, and only its bounded output (`context`) is ever taken out again,
 *   with the run's transcript copy (`transcript-copy.ts`);
 * - `result`, a pickup's session's or a follow-up pass's own answer
 *   (`done` or `failed`), written once by `jig dispatch result` under its token.
 *
 * A record's state is read from those columns and the process table, the
 * claim judged by the shared rules (`shared/liveness.ts`):
 *
 * | Columns | State |
 * | --- | --- |
 * | an exit | ended, with the stage's exit |
 * | a claim whose process is alive under the same identity | alive |
 * | a claim from another host, or an unreadable process table | unknown |
 * | a legacy claim whose process is gone, or a claim from before this host last restarted, and no exit | died, with why |
 * | a headless claim with no confirmed cleanup after wrapper death | unknown, holding its slot |
 * | no claim | pending |
 *
 * Pending, alive and unknown records hold their stage and account slot. Clear a record that cannot be retried with `jig dispatch clear`.
 * An interactive record also ends with its agent (`actions/pickup-hold.ts`).
 *
 * What Control adds while the record runs and when it ends: a drive's
 * unresolved-thread count per ledger round (`samples`, the
 * `thread_samples` table), an interactive session's vendor session id
 * (`sessionId`) and the usage-limit walls it waited on (`episodes`, the
 * `waiting_episodes` table), and, once it ended, the time its outcome row
 * carries (`endedAt`), written in the same transaction as that row.
 */
import {
  asClaim,
  claimState,
  malformedLiveWrapper,
  processFacts,
  uncertainCleanupState,
  type StageSupervision,
} from "./launch-supervision.ts";
import {
  type HarnessName,
  isHarnessName,
} from "../../shared/agent-harness/index.ts";
import { ordinalAnchors } from "./account-ordinal.ts";
import { relaunchAnchors } from "./pickup-relaunch.ts";
import {
  hasStrings,
  isAttempt,
  isWorkspace,
  namesTarget,
  optionalLaunchFields,
} from "./launch-record-options.ts";
import { readNext, type NextOwner } from "./next-owner.ts";
import { type FramedResult, framedOf } from "./framed-result.ts";
import { type KeptReport, readKeptReport } from "./closing-report-store.ts";
import { releaseOf } from "./release.ts";
import { currentTickStarter } from "./tick-starter.ts";
import { readRoundSessions, type RoundSession } from "./round-sessions.ts";
import {
  type PickupRefusal,
  readRefusal,
  type RefusedMember,
  waitsOf,
} from "./pickup-refusal.ts";
export type { PickupRefusal, RefusedMember };
import type { WaitFor } from "./wait-for.ts";
import * as startups from "./session-startup.ts";
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import {
  type HostIdentity,
  type ProcessIdentity,
  thisHost,
} from "../../shared/liveness.ts";
import { type ProcessRow, processTable } from "../../shared/process-table.ts";
import { LAUNCH_RECORD_ID } from "../../shared/records/launch-claims.ts";
import { pendingRearm } from "./rearm-state.ts";
import { pickupClaims } from "./pickup-claim-table.ts";
import { DRIVER_REFUSAL_EXITS } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { stateRoot } from "../receipts.ts";
import { upsertLaunchRecord } from "./launch-record-write.ts";
import { existingStateDb, inTransaction, stateDb, statePath } from "./state.ts";
import type { StaleCause } from "./types.ts";
import { cancelledBeforeExecution } from "./cancellation.ts";
import type { RoutineFields, StandingAnswer } from "./routine-questions.ts";
export { cancelledBeforeExecution } from "./cancellation.ts";
export { UNARMED_FACTS } from "./launch-keep.ts";
import {
  idsOf,
  latestArms,
  latestBy,
  latestDriveRefusals,
} from "./launch-keep.ts";
import { latestPickups } from "./launch-pickups.ts";
import { removeUnwritten, unwrittenOf } from "./unwritten-result.ts";
import { latestDeaths, witnessedState } from "./launch-recovery.ts";
import { rowResult } from "./launch-result.ts";
import { isDrive } from "./launch-kind.ts";
import type { SessionResult } from "./session-result-types.ts";
import { type ControlRows, controlRows, EMPTY } from "./launch-control-rows.ts";
import { settleStewardRequestInTx } from "./steward-requests.ts";
import { isoOf, parseMs } from "../../shared/time.ts";

/** What a launch starts: a re-arm of a stopped drive, a takeover of a wedged one, a pickup's `do-item` session, or a merge's follow-up pass. */
export type LaunchAction =
  | "rearm"
  | "takeover"
  | "pickup"
  | "followup"
  | "steward";

export { isDrive, isInteractive } from "./launch-kind.ts";

/**
 * A pickup's or follow-up pass's own answer, recorded through `jig dispatch
 * result`: `waits` is one a rate limit, a pending arm or the host's test lock stopped (`waitsUntil`).
 */
export type { SessionResult } from "./session-result-types.ts";

/** The runtime's answer to one `launch` call for the record. */
export interface LaunchAttempt {
  at: string;
  /** `sent`: the runtime answered that it started the session; `failed`: it answered that it did not; `lost`: no answer in time. */
  outcome: "sent" | "failed" | "lost";
  detail: string;
}
/** The tick's part of a record. */
export interface LaunchRecord extends RoutineFields {
  /** The last attributable test-lock wait this host observed, retained after it ends. */
  testLockWait?: import("./test-lock-waits.ts").TestLockWait;
  stewardResume?: string;
  stewardDecision?: number;
  stewardContext?: string;
  stewardRequest?: string;
  /** For a stalled pickup's relaunch: the launch record of the pickup it finishes, in that pickup's own tree (`pickup-relaunch.ts`). */
  relaunchOf?: string;
  /** For a stalled pickup's relaunch: the tree's head when it was relaunched; one relaunch per item and head. */
  relaunchHead?: string;
  /** For the relaunch of a pickup stopped on a fault of its host: that fault, which the relaunch's prompt names (`pickup-host-fault.ts`). */
  relaunchFault?: string;
  relaunchDependency?: string;
  /** For the relaunch of a claimed pickup whose push the host's test lock held past its wait (`pickup-lock-wait.ts`): its prompt is to push and go on. */
  relaunchLockWait?: true;
  version: 1;
  id: string;
  /** The plugin release that launched it (`release.ts`), stamped when the record is first written; absent on a record written before releases were named. */
  release?: string;
  /** What started the tick that launched it (`tick-starter.ts`: `sweep`, `probe:forge`, `wake:send`, …), stamped when the record is first written; never the tick that later sees it end. Absent on a record written before it was kept, or when nothing named the tick's starter. */
  startedBy?: string;
  /** When the item or pull request it acts on last changed, as the launching tick read it (a pickup's item's update, a follow-up's merge); absent where the read gave none. The sweep count (`sweep-count.ts`) reads it. */
  changedAt?: string;
  token: string;
  runtime?: "process";
  /** A provider account's launch: its provider and what its wrapper adds to the pass's environment beside the credential it resolves (`provider-launch.ts`); absent for a subscription account's. */
  provider?: import("./provider-environment.ts").ProviderRecord;
  /** The credential-command variable names the machine file named when this launch was admitted. They are names, never values, and let the wrapper withhold the same names if the file changes before it starts. */
  credentialEnv?: string[];
  action: LaunchAction;
  /** The repository's `owner/name` and its local checkout. */
  repo: string;
  repoPath: string;
  /** False for a follow-up on a host that delegates release tracker filing to the owner. */
  followupOwner?: false;
  /** The pull request a drive or a follow-up acts on; `null` for a pickup. */
  pr: number | null;
  /** The item a pickup starts; `null` for a drive or a follow-up. */
  item: string | null;
  account: string;
  /** Launch count for this vendor/configuration directory; absent on older records. */
  accountLaunchOrdinal?: number;
  /** The registered agent harness the account bills through (`shared/agent-harness`). */
  vendor: HarnessName;
  configDir: string;
  /** The machine file's `wall_backoff` when the record was written, for a wall with no known reset. */
  wallBackoffMs: number;
  startupFailureThreshold?: number;
  /** For a headless pass (a drive's, a follow-up's, a pickup's): the pass deadline, in seconds (`0` for none), it was admitted under and runs under (`drive.ts --pass-timeout`, or the wrapper's own deadline on a follow-up's or a pickup's pass, which for a pickup is `dispatch.pickup_deadline`); absent on a record written before it was kept. */
  passTimeoutSec?: number | null;
  /** For a pickup: it runs as a headless pass of `do-item` through the wrapper. Absent on an interactive pickup an earlier release started. */
  headless?: boolean;
  servedPerson?: string;
  ancestorEpic?: string;
  /** Factory-assigned epic whose authority an unassigned child inherits. */
  factoryAncestor?: string;
  ancestors?: string[];
  /** For a pickup of a blocker pulled forward: the served item it blocks, whose authority the claim re-reads. */
  blockingFor?: string;
  /** For a pickup from the ready pool: the launch re-reads it as one, so a later assignment cannot move it to the assigned lane. */
  pooled?: boolean;
  batchItems?: import("./queue-batch.ts").BatchItem[];
  /** For a batch: the default branch's `dispatch.missing_priority` the tick read, which the pass decides with instead of its workspace's file. */
  missingPriority?: import("./types.ts").MissingPriority;
  /** For a headless pass: whether the tick admitted it on a host opted in to Codex's bypass (a Codex pass carries the bypass only when this is `true`), and the host's `drive.codex_pass_args` read with it, which a Codex pass carries before its prompt (absent for none); the wrapper reads neither setting itself, since it can read another user layer from the tick's. */
  codexBypass?: boolean;
  codexPassArgs?: string[];
  /** For a takeover: the record whose driver it replaces, whose slot it takes. */
  replaces: string | null;
  /** Host-driver lock this takeover replaces, if any. */
  replacesHostDriver?: { clone: string; pr: number; since: string };
  /** The ledger facts the launch acted on: the same facts after a refusal are never launched again. */
  facts: string;
  createdAt: string;
  workspace: { id: string; path: string; branch?: string } | null;
  attempts: LaunchAttempt[];
  /** An interactive session's agent, by the id the runtime reports it under, from the launch's receipt. */
  agentId: string | null;
  /** A pickup's route: the model and effort its implementer delegate is to run on (an interactive pickup's session itself ran on them); `null` when the route named none. */
  model: string | null;
  effort: string | null;
  /** A pickup's ended record no longer holds its item: the item left the dispatch states since; `releasedItems` lists the batch members a person's answer released alone. */
  released: boolean;
  releasedItems?: string[];
  /** The members a whole-batch answer's continuation released to act on, kept apart from the members released because they left the queue. */
  continuedItems?: string[];
  /** A pickup's members seen claimed (in progress) after the record ended: each releases only after it returns to the dispatch states. Absent until then. */
  claimedItems?: string[];
  /** @deprecated Kept for records written before claimedItems tracked batch members separately. */
  claimedSeen?: boolean;
  /** The command a follow-up pass runs (the repository's `dispatch.followup_command`); `null` for any other record. */
  command: string | null;
  /** The id of the follow-up marker comment the tick posted for it; `null` until posted, and for any other record. */
  marker: number | null;
  /** Why no tick launches this pending record again: a replay the fresh read could not prove safe. A person clears it. Absent or `null` while it may be replayed. */
  noReplay?: string | null;
  /** A drive's ledger round when it was launched, which its outcome row's rounds count from; `null` when unknown. */
  round?: number | null;
  /** For a re-drive: why it was launched, for its outcome row, and the change it re-drove, which is never re-driven twice; `null` for any other record. */
  redrive?: StaleCause | null;
  /** For a re-arm of a ledger with a recorded exit: the pull request's head and its branch's head it launched at (`failed-rearms.ts`); absent when they did not read. */
  heads?: string | null;
  /** The runtime's `launch` was called for this record, so a launch may have started whether or not its answer was kept. Absent on a record never launched. */
  launchCalled?: boolean;
  /** Explicit re-arm request consumed after a successful launch. */
  rearmLabel?: string | null;
  rearmRequestId?: number;
  /** The request label was successfully removed after this launch was accepted. */
  rearmConsumed?: boolean;
  /** The vendor session id the tick minted for a Claude Code session or follow-up pass and passed to its agent; `null` when none was. */
  sessionId?: string | null;
  /** The dispatched mark the launch's workspace was named and marked with (`dispatchedMark` in `runtime/port.ts`): the stage, the key and this record's id, which join a workspace renamed since to its launch; `null` on a record written before the mark was kept. */
  mark?: string | null;
  /** A drive's unresolved-thread count at each ledger round, recorded the first tick that sees the round (the `thread_samples` table). */
  samples?: ThreadSample[];
  /** When a tick first saw a pickup's workspace hold a pull request; its expectation of opening one is met for good. */
  openedAt?: string;
  /** The usage-limit walls an interactive session was seen waiting on, oldest first (the `waiting_episodes` table). */
  episodes?: WaitingEpisode[];
  /** When the record ended, as its outcome row is timed; written in the same transaction as that row, so a record with it has its row. */
  endedAt?: string;
  /** A reservation cancelled before runtime execution whose shared withdrawal needs retrying. */
  cancelledAt?: string;
  /** When a tick with `--apply` asked the session runtime to end what the run left (`endRun`, `end-runs.ts`); it asks once. */
  runEndedAt?: string;
  /** For a follow-up: the machine file's `failures.rerun_died` when the record was written, kept only when it is `0`, which runs no follow-up again after a death or an unwritten result. */
  rerunDied?: number;
  /** For a follow-up: the repository's `dispatch.followup_within` when the record was written, the longest its follow-up may wait on an arm still pending (`followup-waits.ts`); absent on a record written before it was kept, read as the field's default. */
  followupWithinMs?: number;
  /** For a follow-up's routine run again: the question the earlier pass stopped on and the classes whose standing answers its prompt gives; absent on any other record. */
  standing?: StandingAnswer | null;
  /** The answer a person gave the decision an earlier session of this target stopped on, which this session is handed (`station-answer-store.ts`). */
  answered?: import("./station-answer-store.ts").CarriedAnswer;
}

/** A drive's unresolved review threads at one ledger round. */
export interface ThreadSample {
  round: number;
  threads: number;
  at: string;
}

/**
 * A usage-limit wall an interactive session met, read from the session's
 * own record by the drive's quota adapters: its observation time is the
 * episode's key, so a later wall is a new episode.
 */
export interface WaitingEpisode {
  observedAt: string;
  /** When the wall lifts; `null` when the adapter could not resolve it. */
  resetAt: string | null;
  /** The vendor's own words, trimmed to one line. */
  evidence: string;
  /** Whether the session's last record was still the wall at the latest read. */
  last: boolean;
  /** When the tick last read it. */
  readAt: string;
}

/** The wrapper's process identity (`shared/liveness.ts`), and when it claimed the record. */
export interface LaunchClaim extends ProcessIdentity {
  claimedAt: string;
  /** Durable startup handoff and identities for the supervised stage. */
  supervision?: StageSupervision;
}

export interface LaunchExit {
  context?: string;
  startup?: startups.StartupFailure;
  signInPhrase?: startups.SignInPhrase; // only the recognised phrase
  beforeStage?: true; // process owner publication refused before spawning a stage
  at: string;
  /** The stage's exit code; `null` when it ended on a signal. */
  code: number | null;
  signal: string | null;
  wallUnrecorded?: true; // the stage ended on the account's wall, which the wrapper could not record
  /** For a follow-up pass that ended without recording done: the last `Question:` line of its output, the question it stopped on. */
  said?: string;
  usage?: string; // a drive's exit on drive.ts's usage error: the end of its message, one line
  /** For a Codex pass: the session id it printed at its start, which finds its transcript (`transcript-copy.ts`). */
  session?: string;
}

export type LaunchState =
  | { kind: "pending" }
  | { kind: "alive"; process: LaunchClaim }
  | {
      kind: "unknown";
      reason: string;
      process: LaunchClaim;
      /** It ended on its account's wall, which was never written: the whole account stays closed. */
      wallUnrecorded?: true;
      /** A registered process proved alive even though the launch cannot be settled. */
      liveProcess?: ProcessIdentity;
      /** A process of the launch could not be judged from here (another host's, one never recorded, or a failed read), so it may still run. */
      unjudged?: true;
    }
  | { kind: "died"; reason: string; process: LaunchClaim }
  | {
      kind: "ended";
      exit: LaunchExit;
      process: LaunchClaim | null;
      /** An interactive session whose wrapper still runs: the state its agent finished in. */
      agent?: string;
    };

export interface ReadRecord {
  record: LaunchRecord;
  state: LaunchState;
  /** A pickup's session's or a follow-up pass's recorded answer, as a reader takes it; `null` when none. */
  result: SessionResult | null;
  next?: NextOwner | null;
  /** For a `waits` result, when the pickup or the follow-up may start again (ISO 8601). */
  waitsUntil?: string;
  /** For a `waits` result, what it waits for: a rate limit's reset, or a follow-up's arm still pending (`wait-for.ts`). */
  waitsFor?: WaitFor;
  /** A pickup the repository's start rules refused, recorded with its `failed` result; absent otherwise. */
  refusal?: PickupRefusal | null;
  /** The framed decision the pass recorded when it stopped for a person, its result read as `parked`; absent otherwise. */
  framed?: FramedResult;
  /** When the pass's result or the stage's exit could not be written on this host (`unwritten-result.ts`); absent otherwise. */
  unwritten?: string;
  /** The run's closing report (`closing-report-store.ts`); absent or `null` when it left none. */
  report?: KeptReport | null;
  /** A drive's pass session ids, round by round (`round-sessions.ts`); absent or empty when it recorded none. */
  sessions?: RoundSession[];
}

/** A launch record id: the time it was made, and a random suffix. */
const ID = LAUNCH_RECORD_ID;

/** Whether `id` has a launch record id's shape. */
export function isRecordId(id: string): boolean {
  return ID.test(id);
}

export function newRecordId(
  now: Temporal.Instant = Temporal.Now.instant(),
): string {
  const stamp = isoOf(now)
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${stamp}-${crypto.randomUUID().slice(0, 8)}`;
}
export function newToken(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/** The record's `changedAt` from a read's time: none where the read gave none, or one that is not a time. */
export function changedAtField(
  at: string | null | undefined,
): Pick<LaunchRecord, "changedAt"> {
  return typeof at === "string" && Number.isFinite(parseMs(at))
    ? { changedAt: at }
    : {};
}

/** The release a stored record names, if it reads and names one. */
function storedRelease(text: string): string | undefined {
  try {
    const found: unknown = JSON.parse(text);
    return isMapping(found) && typeof found.release === "string"
      ? found.release
      : undefined;
  } catch (error) {
    swallow(error, "a stored launch record does not read; it names no release");
    return undefined;
  }
}

/**
 * What started the tick that launched a record is the first write's, as the
 * release is. Later lifecycle rewrites receive the original record object,
 * so the first value is recovered from storage rather than dropped.
 */
function stampStarter(
  tick: { startedBy?: string },
  stored: { record: string } | null,
): void {
  if (stored === null) {
    if (tick.startedBy !== undefined) return;
    const startedBy = currentTickStarter();
    if (startedBy !== undefined) tick.startedBy = startedBy;
    return;
  }
  try {
    const found: unknown = JSON.parse(stored.record);
    if (isMapping(found) && typeof found.startedBy === "string")
      tick.startedBy = found.startedBy;
  } catch (error) {
    swallow(error, "a stored launch record does not read; it names no starter");
  }
}

/**
 * Write (or rewrite) the tick's part of a record. The samples and episodes
 * live in their own tables, written where they are observed.
 */
export function writeRecord(record: LaunchRecord, root = stateRoot()): void {
  const { samples: _samples, episodes: _episodes, ...tick } = record;
  const db = stateDb(root);
  // The release in effect at launch is the one that first writes the record; a rewrite by another release keeps it.
  const stored = db
    .query("SELECT record FROM launches WHERE id = ?")
    .get(record.id) as { record: string } | null;
  if (tick.release === undefined) {
    const kept = stored === null ? undefined : storedRelease(stored.record);
    const release = kept ?? (stored === null ? releaseOf() : undefined);
    if (release !== undefined) tick.release = release;
  }
  stampStarter(tick, stored);
  const text = JSON.stringify(tick);
  const reads = isLaunchRecord(JSON.parse(text)) ? 1 : 0;
  upsertLaunchRecord(db, record, text, reads);
}

/** A column's JSON, `undefined` when the column is empty, `null` when it does not parse. */
function parseJson(text: string | null, what: string): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    swallow(error, `${what} does not read`);
    return null;
  }
}

/** Whether a parsed value reads as a launch record (the tick's part, as stored). */
export function isLaunchRecord(value: unknown): value is LaunchRecord {
  return (
    isMapping(value) &&
    value.version === 1 &&
    hasStrings(value, [
      "id",
      "token",
      "account",
      "repo",
      "repoPath",
      "configDir",
      "facts",
      "createdAt",
    ]) &&
    namesTarget(value) &&
    (value.runtime === undefined || value.runtime === "process") &&
    isHarnessName(value.vendor) &&
    typeof value.wallBackoffMs === "number" &&
    (value.replaces === null || typeof value.replaces === "string") &&
    Number.isFinite(parseMs(value.createdAt as string)) &&
    isWorkspace(value.workspace) &&
    Array.isArray(value.attempts) &&
    value.attempts.every(isAttempt) &&
    optionalLaunchFields(value)
  );
}

/** Every change a re-drive record counts as acted on: the one it names now and the ones a replay moved on from. */
export function redrivenChanges(redrive: StaleCause): string[] {
  return [redrive.change, ...(redrive.earlier ?? [])];
}

/** A record as this version reads it: the fields an earlier version did not write, at their defaults. */
function normalized(value: LaunchRecord): LaunchRecord {
  const pickup = value.action === "pickup";
  return {
    ...value,
    pr: pickup ? null : value.pr,
    item: pickup ? value.item : null,
    agentId: value.agentId ?? null,
    model: value.model ?? null,
    effort: value.effort ?? null,
    released: value.released === true,
    redrive: value.redrive ?? null,
    ...followupFields(value),
    ...controlFields(value),
  };
}

/** What Control keeps on a record, at its defaults where it was never written. */
function controlFields(
  value: LaunchRecord,
): Pick<LaunchRecord, "round" | "sessionId" | "mark"> {
  return {
    round: value.round ?? null,
    sessionId: value.sessionId ?? null,
    mark: value.mark ?? null,
  };
}

/** A follow-up's command and marker; `null` for any other record. */
function followupFields(
  value: LaunchRecord,
): Pick<LaunchRecord, "command" | "marker"> {
  if (value.action !== "followup") return { command: null, marker: null };
  return { command: value.command ?? null, marker: value.marker ?? null };
}

/** What a record acts on, as the plan names it: the item, else `PR #<n>`. */
export function targetOf(
  record: Pick<LaunchRecord, "item" | "pr"> &
    Partial<Pick<LaunchRecord, "action">>,
): string {
  if (record.action === "steward") return "the steward";
  return record.item ?? `PR #${String(record.pr)}`;
}

function isExit(value: unknown): value is LaunchExit {
  return (
    isMapping(value) &&
    typeof value.at === "string" &&
    (value.code === null || typeof value.code === "number") &&
    (value.usage === undefined || typeof value.usage === "string")
  );
}

/** One record's row as the table holds it. */
export interface LaunchRow {
  id: string;
  record: string;
  claim: string | null;
  exit: string | null;
  result: string | null;
  result_next?: string | null;
  /** A pickup that waits on a tracker's rate limit: when it may start again. */
  result_until?: string | null;
  /** What a `waits` result waits for, as JSON (`wait-for.ts`). */
  result_wait?: string | null;
  refusal?: string | null;
  /** A pass's framed decision, kept beside its `failed` result, which reads as `parked` (`framed-result.ts`). */
  result_decision?: string | null;
  report?: string | null;
  sessions?: string | null;
}

/** The tick's part of a row, with its samples and episodes; `null` when it does not read as a record. */
export function recordOf(
  row: LaunchRow,
  root: string,
  control?: Map<string, ControlRows>,
  db: Database = stateDb(root),
): LaunchRecord | null {
  const value = parseJson(row.record, `launch record ${row.id}`);
  // A record whose embedded id names another row would read that row's claim and exit.
  if (!isLaunchRecord(value) || value.id !== row.id) return null;
  // A supplied map is authoritative: a launch it lacks has no samples or episodes.
  const rows =
    control === undefined
      ? controlRows(root, row.id).get(row.id)
      : control.get(row.id);
  const record = normalized(value);
  const claims = pickupClaims(row.id, db);
  if (claims.length > 0)
    record.claimedItems = [
      ...new Set([...(record.claimedItems ?? []), ...claims]),
    ];
  return { ...record, ...(rows ?? EMPTY) };
}

function launchRow(id: string, root: string): LaunchRow | null {
  return stateDb(root)
    .query("SELECT * FROM launches WHERE id = ?")
    .get(id) as LaunchRow | null;
}

/** A record by its id; `null` when there is none, or it does not read. */
export function readRecord(
  id: string,
  root = stateRoot(),
): LaunchRecord | null {
  const row = launchRow(id, root);
  return row === null ? null : recordOf(row, root);
}

/**
 * A record whose stage's exit is written, with its state and its answer as a
 * tick reads them; `null` when there is none, it does not read, or no exit is
 * written yet.
 */
export function readEnded(id: string, root = stateRoot()): ReadRecord | null {
  const row = launchRow(id, root);
  const record = row === null ? null : recordOf(row, root);
  if (row === null || record === null || exitOf(row) === null) return null;
  return {
    record,
    state: stateOf(row, null, thisHost()),
    ...answerOf(row, record, root),
  };
}

/** What a row says the session answered (its result, handoff, refusal, framed decision and closing report), and the evidence that it could not be written. */
function answerOf(
  row: LaunchRow,
  record: LaunchRecord,
  root: string,
): Omit<ReadRecord, "record" | "state"> {
  return {
    result: rowResult(row),
    next: readNext(row.result_next),
    ...waitsOf(row),
    refusal: readRefusal(row.refusal),
    ...framedOf(row.result_decision),
    ...unwrittenOf(root, row.id, record.token),
    report: readKeptReport(row.report),
    sessions: readRoundSessions(row.sessions),
  };
}

export { asResult, readResult, recordResult } from "./launch-result.ts";

/** A row's claim: `undefined` when none, `null` when it does not read. */
export function claimOf(row: LaunchRow): LaunchClaim | null | undefined {
  const value = parseJson(row.claim, `the claim of launch record ${row.id}`);
  if (value === undefined) return undefined;
  return asClaim(value);
}

/** Claim a pending launch once, while it is still open and uncancelled. */
export function claimRecord(
  id: string,
  identity: LaunchClaim,
  root = stateRoot(),
): boolean {
  const done = stateDb(root)
    .query(
      `UPDATE launches SET claim = ? WHERE id = ? AND claim IS NULL
       AND exit IS NULL AND json_type(record, '$.cancelledAt') IS NULL`,
    )
    .run(JSON.stringify(identity), id);
  return done.changes === 1;
}

/** Record the stage's exit; the first one written stands. */
export function recordExit(
  id: string,
  exit: LaunchExit,
  root = stateRoot(),
): void {
  stateDb(root)
    .query("UPDATE launches SET exit = ? WHERE id = ? AND exit IS NULL")
    .run(JSON.stringify(exit), id);
}

/** A row's exit, when it has one that reads. */
function exitOf(row: Pick<LaunchRow, "id" | "exit">): LaunchExit | null {
  const exit = parseJson(row.exit, `the exit of launch record ${row.id}`);
  return isExit(exit) ? exit : null;
}

/** The ids among `ids` whose exit says the account's wall could not be recorded. */
export function unrecordedWalls(ids: string[], root = stateRoot()): string[] {
  const db = existingStateDb(root);
  if (db === null || ids.length === 0) return [];
  const found: string[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = db
      .query(
        `SELECT id, exit FROM launches WHERE exit IS NOT NULL AND id IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(...chunk) as Array<Pick<LaunchRow, "id" | "exit">>;
    for (const r of rows)
      if (exitOf(r)?.wallUnrecorded === true) found.push(r.id);
  }
  return found;
}

const NO_PROCESS: LaunchClaim = {
  hostId: "",
  host: "",
  bootId: "",
  pid: 0,
  start: "",
  claimedAt: "",
};

/** The state of a launch that ended on its account's wall, which was never written: the account stays held until a person clears the record. */
function wallUnrecordedState(
  claim: LaunchClaim | null | undefined,
  rows: ProcessRow[] | null,
  here: HostIdentity,
): LaunchState {
  return {
    kind: "unknown",
    reason: "it ended on its account's wall, which could not be recorded",
    wallUnrecorded: true,
    process: claim ?? NO_PROCESS,
    // Only a judged process table proves the stage's processes gone.
    ...(claim == null
      ? { unjudged: true as const }
      : processFacts(claim, rows, here)),
  };
}

/** One record's state, read from its row and `rows` (one process-table read per tick). */
function stateOf(
  row: LaunchRow,
  rows: ProcessRow[] | null,
  here: HostIdentity,
): LaunchState {
  const exit = exitOf(row);
  const claim = claimOf(row);
  const uncertain = uncertainCleanupState(claim, rows, here);
  if (uncertain !== null) return uncertain;
  if (exit?.wallUnrecorded === true)
    return wallUnrecordedState(claim, rows, here);
  if (exit !== null)
    return {
      kind: "ended",
      exit: { ...exit, signal: exit.signal ?? null },
      process: claim ?? null,
    };
  if (claim === undefined) {
    const record = parseJson(row.record, `launch record ${row.id}`);
    if (isMapping(record) && typeof record.cancelledAt === "string")
      return {
        kind: "died",
        reason: "its reservation was cancelled before execution",
        process: NO_PROCESS,
      };
    return { kind: "pending" };
  }
  if (claim === null) {
    const liveWrapper = malformedLiveWrapper(
      parseJson(row.claim, `the claim of launch record ${row.id}`),
      rows,
      here,
    );
    if (liveWrapper !== undefined)
      return {
        kind: "unknown",
        reason:
          "its supervision handoff does not read while a recorded process is alive",
        process: liveWrapper,
        liveProcess: liveWrapper,
      };
  }
  if (claim === null)
    return {
      kind: "unknown",
      reason: "its claim does not read",
      process: NO_PROCESS,
      unjudged: true,
    };
  return claimState(claim, rows, here);
}

/**
 * Every record with its state as judged from `here`, oldest first; a row
 * that does not read is left out and named. A reader that must not migrate
 * the database passes its own read-only connection as `db`.
 */
export async function readLaunches(
  root = stateRoot(),
  here: HostIdentity = thisHost(),
  db: Database = stateDb(root),
): Promise<{
  records: ReadRecord[];
  unreadable: string[];
}> {
  const all = db
    .query("SELECT * FROM launches ORDER BY id")
    .all() as LaunchRow[];
  const rows = all.length === 0 ? [] : await processTable();
  const control = controlRows(root, undefined, db);
  const records: ReadRecord[] = [];
  const unreadable: string[] = [];
  for (const row of all) {
    const record = recordOf(row, root, control, db);
    if (record === null) {
      unreadable.push(`launch record ${row.id} in ${statePath(root)}`);
      continue;
    }
    records.push({
      record,
      state: witnessedState(stateOf(row, rows, here), record, root),
      ...answerOf(row, record, root),
    });
  }
  return { records, unreadable };
}

/** The states that hold their stage and their account's slot. */
export function holds(state: LaunchState): boolean {
  return (
    state.kind === "pending" ||
    state.kind === "alive" ||
    state.kind === "unknown"
  );
}

/**
 * The ids of each pull request's latest record when it ended on a refusal of
 * a second driver: the stage's answer for as long as the ledger facts hold.
 */
function latestRefusals(records: ReadRecord[]): Set<string> {
  // Pull request numbers repeat across repositories: key by both.
  const latest = latestBy(records, ({ record: r }) =>
    isDrive(r) ? `${r.repo}#${String(r.pr)}` : null,
  );
  return idsOf(
    latest,
    ({ state }) =>
      state.kind === "ended" &&
      state.exit.code !== null &&
      DRIVER_REFUSAL_EXITS.has(state.exit.code),
  );
}

/**
 * The ids of each change's latest re-drive record: a change is never
 * re-driven twice, and the record is the only evidence of that, so every
 * change a pull request has been re-driven for keeps one.
 */
function latestRedrives(records: ReadRecord[]): Set<string> {
  // One pass: the newest record naming each change, over its whole history.
  const latest = new Map<string, ReadRecord>();
  for (const r of records) {
    if (!isDrive(r.record) || !r.record.redrive) continue;
    const prefix = `${r.record.repo}#${String(r.record.pr)}\0`;
    for (const c of redrivenChanges(r.record.redrive)) {
      const key = prefix + c;
      const seen = latest.get(key);
      if (seen === undefined || r.record.createdAt >= seen.record.createdAt)
        latest.set(key, r);
    }
  }
  return new Set([...latest.values()].map((r) => r.record.id));
}

/** When an ended or died record finished; `null` for one still holding its stage. */
function finishedAt(record: LaunchRecord, state: LaunchState): number | null {
  if (state.kind === "ended") return parseMs(state.exit.at);
  return state.kind === "died" ? parseMs(record.createdAt) : null;
}

/** Remove the rows of ended or died records older than the retention, in one transaction. */
export function pruneLaunches(
  records: ReadRecord[],
  nowMs: number,
  days: number,
  root = stateRoot(),
): string[] {
  const cutoff = nowMs - days * 86_400_000;
  const kept = latestRefusals(records);
  for (const id of ordinalAnchors(records)) kept.add(id);
  for (const id of relaunchAnchors(records)) kept.add(id);
  const settled = settledEnds(root);
  for (const id of startups.unsettledStartups(records, settled)) kept.add(id);
  for (const latest of [
    latestPickups,
    latestRedrives,
    latestArms,
    latestDriveRefusals,
    latestDeaths,
  ])
    for (const id of latest(records)) kept.add(id);
  for (const r of records)
    if (
      pendingRearm(r.record, r.state) ||
      (cancelledBeforeExecution(r) && !settled.has(r.record.id))
    )
      kept.add(r.record.id);
  const removed = records.filter(({ record, state }) => {
    const at = kept.has(record.id) ? null : finishedAt(record, state);
    return at !== null && Number.isFinite(at) && at <= cutoff;
  });
  if (removed.length === 0) return [];
  const db = stateDb(root);
  const remove = db.query("DELETE FROM launches WHERE id = ?");
  const removeNudges = db.query("DELETE FROM nudges WHERE record = ?");
  const removeSettled = db.query("DELETE FROM settled_ends WHERE record = ?");
  const preserveProcessCompletion = db.query(
    "INSERT OR REPLACE INTO process_worktree_completions (id, record, claim, exit) VALUES (?, ?, ?, ?)",
  );
  inTransaction(db, () => {
    for (const { record, state } of removed) {
      if (
        record.workspace !== null &&
        state.kind === "ended" &&
        state.process !== null &&
        existsSync(record.workspace.path)
      )
        preserveProcessCompletion.run(
          record.id,
          JSON.stringify(record),
          JSON.stringify(state.process),
          JSON.stringify(state.exit),
        );
      settleStewardRequestInTx(db, record, state);
      remove.run(record.id);
      removeNudges.run(record.id);
      removeSettled.run(record.id);
    }
  });
  const ids = removed.map(({ record }) => record.id);
  removeUnwritten(root, ids);
  return ids;
}

/** The launch records whose claim ends are all written on the forge, so their pull requests need no read to be ended. */
export function settledEnds(root = stateRoot()): Set<string> {
  const rows = stateDb(root).query("SELECT record FROM settled_ends").all() as {
    record: string;
  }[];
  return new Set(rows.map((r) => r.record));
}

/** Record that these launch records owe no claim end any more. */
export function settleEnds(
  ids: readonly string[],
  at: string,
  root = stateRoot(),
): void {
  if (ids.length === 0) return;
  const db = stateDb(root);
  const insert = db.query(
    "INSERT OR IGNORE INTO settled_ends (record, at) VALUES (?, ?)",
  );
  inTransaction(db, () => {
    for (const id of ids) insert.run(id, at);
  });
}

/** Remove a record: one the runtime answered it started nothing for, or one a person cleared. */
export function removeRecord(id: string, root = stateRoot()): void {
  const db = stateDb(root);
  inTransaction(db, () => {
    db.query("DELETE FROM launches WHERE id = ?").run(id);
    db.query("DELETE FROM settled_ends WHERE record = ?").run(id);
  });
  removeUnwritten(root, [id]);
}

/** A row as `inspectRow` read it: what a conditional removal compares against. */
export interface InspectedRow {
  /** The record, or `null` when it does not read. */
  record: LaunchRecord | null;
  /** The state the claim and exit say, which holds whether or not the record reads. */
  state: LaunchState;
  claim: string | null;
  exit: string | null;
}

/** One row's record and state, whether or not its record reads; `null` when there is no such row. */
export async function inspectRow(
  id: string,
  root = stateRoot(),
  timeoutSec = 5,
): Promise<InspectedRow | null> {
  const row = launchRow(id, root);
  if (row === null) return null;
  const rows = await processTable(timeoutSec);
  return {
    record: recordOf(row, root),
    state: stateOf(row, rows, thisHost()),
    claim: row.claim,
    exit: row.exit,
  };
}

/**
 * Remove a row only while its claim and exit are still what `seen` read:
 * a wrapper that claimed it, or an exit written, since leaves it in place.
 * A cancelled pending row can be retained as settlement evidence; true still gives its slot back.
 */
export function removeRecordIf(
  id: string,
  seen: Pick<InspectedRow, "claim" | "exit"> &
    Partial<Pick<InspectedRow, "record" | "state">>,
  root = stateRoot(),
  keepCancelled = false,
): boolean {
  const db = stateDb(root);
  return inTransaction(db, () => {
    if (keepCancelled) {
      const row = launchRow(id, root);
      if (row === null || row.claim !== seen.claim || row.exit !== seen.exit)
        return false;
      if (recordOf(row, root)?.cancelledAt !== undefined) return true;
    }
    const result = db
      .query("DELETE FROM launches WHERE id = ? AND claim IS ? AND exit IS ?")
      .run(id, seen.claim, seen.exit);
    if (result.changes === 0) return false;
    if (seen.record != null && seen.state !== undefined)
      settleStewardRequestInTx(db, seen.record, seen.state);
    db.query("DELETE FROM nudges WHERE record = ?").run(id);
    removeUnwritten(root, [id]);
    return true;
  });
}
