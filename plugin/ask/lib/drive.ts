import { readsBaseHead } from "../../dispatch/lib/sources/ledger-stop-evidence.ts";
import { derivedNext } from "../../dispatch/lib/next-owner.ts";
/**
 * The `drive` station of a pull request: who drives it, the state of its
 * drive, what that waits on and how its last launch ended, from the records
 * the drive and the dispatcher keep. The pull request and its comments are
 * read once, and the comments shared by the drive ledger, the launch claims,
 * the merge-ready announcements and the answers. The ledger's stop is placed
 * by the dispatcher's own classifier (`dispatch/lib/sources/ledgers.ts`),
 * with the exit named from the drive's terminal-state registry, so a drive's
 * state means here what it means to the tick.
 *
 * Here, this machine's launch records name the account, the session and
 * whether the process runs; elsewhere the forge's launch claims say which
 * host holds a launch and how the last one ended. A drive nobody dispatched
 * is read from its listing in a checkout, with the doctor's verdict and its
 * recovery command, printed and never run.
 */
import {
  DRIVE_EXIT,
  driveExitName,
} from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { LIVENESS_READ_FAILED } from "../../skills/drive-pr/scripts/lib/status/probe-stop.ts";
import { stallThresholdMs } from "../../skills/drive-pr/scripts/lib/doctor.ts";
import {
  type Ledger,
  type LedgerSnapshot,
  snapshotFrom,
} from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import {
  inboxPath,
  mailboxDir,
  readInboxMessages,
} from "../../skills/drive-pr/scripts/lib/state/mailbox.ts";
import {
  announcementsOf,
  MERGE_READY,
} from "../../skills/drive-pr/scripts/lib/announce.ts";
import { listedFrom } from "../../shared/records/forge-claims.ts";
import { sharedClaimsFrom } from "../../shared/records/shared-forge.ts";
import {
  current,
  open,
  type ReadClaim,
  type SharedClaim,
  winners,
} from "../../shared/records/shared.ts";
import { settleConflictStops } from "../../dispatch/lib/actions/drive-hold.ts";
import {
  unarmedHold,
  type UnarmedHold,
} from "../../dispatch/lib/unarmed-hold.ts";
import { settlesWithPerson } from "../../dispatch/lib/redrive-settle.ts";
import { isDrive } from "../../dispatch/lib/launches.ts";
import { settleSharedConflictStops } from "../../dispatch/lib/shared-launches.ts";
import { driveClass, lastEnded } from "../../dispatch/lib/log.ts";
import type {
  Classified,
  PrFacts,
} from "../../dispatch/lib/sources/ledgers.ts";
import type { DriverPresence } from "../../dispatch/lib/sources/silent-driver.ts";
import {
  diedDetail,
  diedOf,
  goneDriverWait,
  runningPresence,
} from "./drive-gone.ts";
import { statePath } from "../../dispatch/lib/state.ts";
import {
  type Holder,
  type Last,
  personWait,
  type ThreadEntry,
  type WaitsOn,
} from "./answer.ts";
import { type HoldFacts, heldStopWait } from "./hold-wait.ts";
import { placeLedger, readyFailureCiHoldDetail } from "./drive-placement.ts";
import { actOfLineNeed } from "../../shared/acts.ts";
import { busyHolderNeed } from "./line-needs.ts";
import { personAct } from "./waiting.ts";
import { lineParkOf, parkedWait } from "./park-wait.ts";
import {
  parkReading,
  readParkAnswers,
  parkAnswerEntries,
  parkAnswerSummary,
  type ParkAnswers,
  questionEntry,
} from "./park-reading.ts";
import { keptAnswerEntries } from "./kept-answers.ts";
import {
  type CommentFields,
  commentFields,
  type PullDoc,
  readBranchHead,
  readComments,
} from "./forge.ts";
import { localDriveRow, type DriveRow } from "./local.ts";
import { takeoverSettled } from "./drive-takeover.ts";
import { convergedWait } from "./merge.ts";
import {
  type AskContext,
  dispatcherReads,
  holdingRecord,
  holdingRecordsOf,
  labelThread,
  lastOfRow,
  pullFor,
  recordHolder,
  type StationAnswer,
} from "./station.ts";
import {
  answerEntries,
  claimEntries,
  commentUrl,
  localLaunchEntries,
  logEntries,
  loggedRecords,
} from "./thread.ts";
import type { ReadRecord } from "../../dispatch/lib/launches.ts";
import {
  diagnosticDetail,
  diagnosticWait,
  locallyStopped,
  sameDriver,
} from "./hold-diagnosis.ts";
import type { LogRow } from "../../dispatch/lib/log.ts";
import { currentMs, parseMs } from "../../shared/time.ts";

/** What the drive's reads found. */
interface DriveReads {
  keptAnswers: ThreadEntry[];
  parks: ParkAnswers | null;
  pull: PullDoc;
  comments: CommentFields[] | null;
  snapshot: LedgerSnapshot | null;
  claims: SharedClaim[];
  records: ReadRecord[];
  rows: LogRow[];
  row: DriveRow | null;
}

/** The ledger a snapshot holds, or why it holds none this reader reads; `null` reason when it holds none at all. */
function ledgerOf(snapshot: LedgerSnapshot | null): Ledger | string | null {
  if (snapshot === null) return "the pull request's comments were not read";
  if (snapshot.unreadable.length > 0)
    return "a drive ledger or claim author's repository permission could not be verified";
  const canonical = snapshot.canonical;
  if (canonical === null)
    return snapshot.malformed.length > 0
      ? "its drive ledger comment does not read"
      : null;
  if (canonical.parsed.kind === "ledger") return canonical.parsed.ledger;
  return canonical.parsed.kind === "unknown-version"
    ? `its drive ledger is version ${String(canonical.parsed.version)}, which this reader does not know`
    : `its drive ledger does not read: ${canonical.parsed.reason}`;
}

/** The state of a drive in its own words: `running`, the registry's name of its stop, or why neither. */
function stateOf(
  ledger: Ledger | string | null,
  pull: PullDoc,
  row: DriveRow | null,
): { state: string; detail: string } {
  const closed =
    pull.state === "MERGED"
      ? { state: "merged", detail: `merged ${pull.mergedAt ?? ""}`.trim() }
      : pull.state === "CLOSED"
        ? { state: "closed", detail: "the pull request is closed" }
        : null;
  if (ledger === null)
    return (
      closed ??
      (row?.lock === "live"
        ? {
            state: "running",
            detail: "a driver holds its lock; it has written no ledger yet",
          }
        : {
            state: "not driven",
            detail: "no drive ledger on the pull request",
          })
    );
  if (typeof ledger === "string")
    return closed ?? { state: "unknown", detail: ledger };
  const d = ledger.driver;
  const at = `round ${ledger.round}, ledger written ${d.heartbeat}`;
  if (closed !== null)
    return { ...closed, detail: `${closed.detail}; the drive's ${at}` };
  if (d.state === "running") return runningState(d, at);
  return stoppedState(d, at);
}

function runningState(
  d: Ledger["driver"],
  at: string,
): { state: string; detail: string } {
  return {
    state: "running",
    detail:
      d.personStop === undefined
        ? at
        : `${at}; stop requested by a person: ${d.personStop.reason || "operator stop"}; termination is not yet recorded`,
  };
}

function stoppedState(
  d: Ledger["driver"],
  at: string,
): { state: string; detail: string } {
  if (d.personStop !== undefined)
    return {
      state: "stopped by a person",
      detail: `${d.personStop.reason || "operator stop"}; ${at}`,
    };
  if (d.exit === undefined)
    return {
      state: "stopped with no recorded cause",
      detail: `stopped with no recorded cause; ${at}`,
    };
  if (d.probe?.state === LIVENESS_READ_FAILED)
    return {
      state: "stopped on an unanswered liveness read",
      detail: `${d.probe.reason}; ${at}`,
    };
  const name = driveExitName(d.exit);
  return {
    state: name ?? `exit ${d.exit}`,
    detail: `stopped exit ${d.exit}; ${at}`,
  };
}

/** Why a stop on a conflict, a stall or a spent CI-repair budget is a person's to settle, when this machine or another host already re-drove it for the change it shows now; `null` otherwise. */
function conflictSettled(
  placed: Classified,
  ledger: Ledger,
  r: DriveReads,
  host: string | null,
): string | null {
  if (
    placed.class !== "stale" ||
    placed.stale === undefined ||
    !settlesWithPerson(placed.stale)
  )
    return null;
  const own = settleConflictStops(
    [
      {
        number: r.pull.number,
        url: r.pull.url,
        title: r.pull.title,
        head: r.pull.head,
        class: placed.class,
        why: placed.why,
        stale: placed.stale,
        evidence: {
          generation: ledger.generation,
          exit: ledger.driver.exit ?? null,
          heartbeat: ledger.driver.heartbeat,
          mergeable: r.pull.mergeable ?? null,
        },
      },
    ],
    r.records,
  );
  // Another host's ended re-drive settles it as the dispatcher's tick does; a machine whose own name is unknown holds no claims of its own to tell apart.
  const [settled] = settleSharedConflictStops(
    own,
    new Map([[r.pull.number, { ok: true, value: r.claims }]]),
    host ?? "",
  );
  return settled?.class === "needs-person" ? settled.why : null;
}

/** A stall bound to its tree is re-driven only there, and whether an open workspace holds it is the dispatcher's read of its runtime, not this one's. */
function staleWhy(placed: { why: string; stale?: { tree?: unknown } }): string {
  return placed.stale?.tree === undefined
    ? placed.why
    : `${placed.why}; the dispatcher refuses it, and a person recovers the work, where no open workspace on its host holds that tree`;
}

/** Whether a running launch answers for the drive: it says nothing of a park, a stale ledger or a silent one. */
function runningLaunchSpeaks(holder: Holder | "none", cls: string): boolean {
  const alive = holder !== "none" && holder.process === "alive";
  return alive && !["parked", "stale", "silent"].includes(cls);
}

/** The wait of a drive that settles by itself where a dispatcher is known to re-arm it, else the person's. */
function rearmWait(dispatched: boolean, why: string): WaitsOn {
  return dispatched
    ? { waiting: why }
    : personWait("re-arm", `${why}; no dispatcher is known to re-arm it`);
}

/** What the hold diagnosis reads of this machine's launch records. */
function holdFactsOf(dispatched: boolean, r: DriveReads): HoldFacts {
  return {
    dispatched,
    record: holdingRecord(r.records),
    holding: holdingRecordsOf(r.records),
  };
}

/** What a pull request that is no longer open waits on: nothing, unless a launch record still holds its drive. */
function closedWait(
  reads: DriveReads,
  holder: Holder | "none",
  holdFacts: HoldFacts,
): WaitsOn {
  const mergedAt = reads.pull.mergedAt ?? "";
  return heldStopWait(holder, "done", false, mergedAt, holdFacts) ?? "none";
}

/** What the drive waits on, from the class the dispatcher's classifier places its ledger in. */
function waitsOnOf(
  ledger: Ledger,
  r: DriveReads,
  ctx: AskContext,
  holder: Holder | "none",
  base: PrFacts["base"],
  merge: WaitsOn,
): WaitsOn {
  const busy = busyHolderNeed(ctx, r.pull.number);
  if (busy !== undefined)
    return personWait(personAct(busy.cause), busy.reason, {
      act: actOfLineNeed(busy),
    });
  const placed = placeLedger(ledger, r, base);
  const settled = conflictSettled(placed, ledger, r, ctx.host);
  if (settled !== null) return personWait("re-arm", settled);
  // A dispatcher re-arms what settles by itself: this machine's, or one whose launch claims are on the pull request.
  const dispatched = ctx.dispatches || current(r.claims) !== null;
  const rearm = (why: string): WaitsOn => rearmWait(dispatched, why);
  const onHold = heldStopWait(
    holder,
    placed.class,
    ledger.driver.state === "running",
    ledger.driver.heartbeat,
    holdFactsOf(dispatched, r),
  );
  if (onHold !== null) return onHold;
  // A running launch says nothing of a park nobody answered or of a ledger gone silent.
  if (runningLaunchSpeaks(holder, placed.class)) return "none";
  switch (placed.class) {
    case "driven":
      return "none";
    case "parked":
      return parkedWait(
        ledger.parked,
        r.parks,
        r.pull.author,
        placed.why,
        lineParkOf(ctx, r.pull.number),
      );
    case "re-armable":
      return rearm(placed.why);
    case "stale":
      return rearm(staleWhy(placed));
    case "refused":
    case "unplaced":
      return { waiting: placed.why };
    case "done":
      return ledger.driver.exit === DRIVE_EXIT.CONVERGED ? merge : "none";
    default:
      return personWait("re-arm", placed.why);
  }
}

/** An open launch claim's launch as the holder: another host's, unless the claim names this one. */
function claimHolder(
  claim: ReadClaim,
  ctx: AskContext,
  generation: number | null,
): Holder {
  const { host, action } = claim.says.value;
  return {
    stage: action,
    host:
      host !== null && host === ctx.host ? "this machine" : (host ?? "unknown"),
    generation,
    process: "unknown",
    why: `launch claim ${claim.id} has no end; whether its process runs is its host's to know`,
    ...(claim.says.value.at === "" ? {} : { since: claim.says.value.at }),
  };
}

/** A driver nobody dispatched as the holder: one whose lock this clone holds, or one a fresh running ledger names. */
function driverHolder(
  r: DriveReads,
  ledger: Ledger | null,
  generation: number | null,
): Holder | "none" {
  // A running ledger past the lease window is a silent driver, not a holder: what it waits on says so.
  const beat = parseMs(ledger?.driver.heartbeat ?? "");
  const driven =
    ledger?.driver.state === "running" &&
    currentMs() - beat <= stallThresholdMs();
  if (sameDriver(r.row, ledger) && r.row?.doctor?.ciHold?.driver === "dead")
    return "none";
  const local =
    r.row?.lock === "live" &&
    (r.row.doctor?.ciHold === undefined ||
      r.row.doctor.ciHold.driver === "alive");
  if (!driven && !local) return "none";
  const doctor = r.row?.doctor;
  const why = local
    ? `a driver nobody dispatched holds its lock in this clone${doctor ? `; the doctor reads it ${doctor.verdict}` : ""}`
    : "the ledger reports a running driver; its process liveness and ownership are unknown";
  const account = r.row?.account ?? null;
  return {
    stage: "drive",
    host: local ? "this machine" : "unknown",
    generation,
    process: local ? "alive" : "unknown",
    why,
    ...(account === null ? {} : { local: { account } }),
  };
}

/** Whether only the ledger says the drive runs: no launch of this machine, no open launch claim and no live lock here holds it. */
function ledgerOnly(r: DriveReads): boolean {
  const claim = current(r.claims);
  return (
    holdingRecord(r.records) === null &&
    (claim === null || !open(claim)) &&
    r.row?.lock !== "live"
  );
}

/** The holder: this machine's launch, else an open launch claim, else a live driver nobody dispatched. */
const UNVERIFIED_CLAIM =
  "a drive launch claim author's repository permission could not be verified";

/** Whether a launch claim's author could not be verified, so the claim may hold the drive. */
function launchClaimUnverified(r: DriveReads): boolean {
  return r.claims.some((claim) => claim.authorityUnverified === true);
}

/** The holder the records name, or none once the running driver died. */
function liveHolder(
  r: DriveReads,
  ledger: Ledger | null,
  ctx: AskContext,
  died: ReturnType<typeof diedOf>,
): Holder | "none" {
  return died === null ? holderOf(r, ledger, ctx) : "none";
}

/** A holder that cannot be ruled out: a launch claim whose author's repository permission did not read. */
function unverifiedHolder(r: DriveReads): Holder {
  return {
    stage: "rearm",
    host: "unknown",
    generation: r.row?.generation ?? null,
    process: "unknown",
    why: UNVERIFIED_CLAIM,
  };
}

function holderOf(
  r: DriveReads,
  ledger: Ledger | null,
  ctx: AskContext,
): Holder | "none" {
  const generation = r.row?.generation ?? null;
  const record = holdingRecord(r.records);
  if (record !== null) return recordHolder(record, generation);
  const claim = current(r.claims);
  if (claim !== null && open(claim)) return claimHolder(claim, ctx, generation);
  return driverHolder(r, ledger, generation);
}

/** The last ended launch: the outcome log's row, else the latest claim's end on the forge. */
function lastOf(r: DriveReads): Last | null {
  const row = lastEnded(r.rows, ["rearm", "takeover"]);
  const fromRow = row === null ? null : lastOfRow(row);
  const ended = winners(r.claims)
    .filter((c) => c.says.value.end !== null)
    .sort((a, b) => b.id - a.id)[0];
  const claimed = ended === undefined ? null : lastOfClaim(r, ended);
  // The newer of the two ends: another host may have ended a launch after this machine's last row.
  if (fromRow === null || claimed === null) return fromRow ?? claimed;
  return (parseMs(claimed.at) || 0) > (parseMs(fromRow.at) || 0)
    ? claimed
    : fromRow;
}

/** A launch claim's end as the last launch. */
function lastOfClaim(r: DriveReads, ended: ReadClaim): Last | null {
  const end = ended.says.value.end;
  if (end == null) return null;
  if (end.state === "died")
    return {
      class: "died",
      at: end.at,
      reason: end.reason,
      from: "launch claim",
      next: derivedNext("rearm", "died", end.reason),
    };
  const placed =
    end.exit === null
      ? { class: "unknown", reason: "it ended with no exit" }
      : driveClass(
          end.exit,
          r.pull.state === "MERGED"
            ? true
            : r.pull.state === "CLOSED"
              ? false
              : null,
        );
  return {
    class: placed.class,
    at: end.at,
    reason: placed.reason,
    from: "launch claim",
    next: derivedNext("rearm", placed.class, placed.reason, end.exit),
  };
}

/** The ledger's parked questions and its stop. */
function ledgerEntries(
  ledger: Ledger | null,
  name: string,
  url: string,
): ThreadEntry[] {
  if (ledger === null) return [];
  const record = { kind: "drive-ledger", url };
  const entries: ThreadEntry[] = ledger.parked.map((p) =>
    questionEntry(p, ledger.driver.heartbeat, name, record),
  );
  const { state, exit, heartbeat } = ledger.driver;
  if (state === "stopped")
    entries.push({
      at: heartbeat,
      kind: "outcome",
      from: name,
      to: "a person",
      text:
        exit === undefined
          ? "stopped"
          : `stopped exit ${exit} (${driveExitName(exit) ?? "unnamed"})`,
      record,
    });
  return entries;
}

/** The merge-ready announcements among the comments, as the forge-claims rule reads them. */
function announcementEntries(
  comments: readonly CommentFields[],
  r: DriveReads,
  ctx: AskContext,
): ThreadEntry[] {
  const target = { repo: ctx.address.repo, number: r.pull.number };
  const listed = listedFrom(
    MERGE_READY,
    comments.map(rawComment),
    target,
    ctx.login,
  );
  return announcementsOf(listed)
    .filter((a) => a.unreadable === undefined)
    .map((a) => ({
      at: comments.find((c) => c.id === a.id)?.createdAt ?? "",
      kind: "outcome" as const,
      from: ctx.name,
      to: "a person",
      text: `safe to merge at ${a.head}`,
      record: { kind: "drive-merge-ready", url: commentUrl(r.pull.url, a.id) },
    }));
}

/** The thread's entries from the records the answer already read. */
function recordEntries(
  r: DriveReads,
  ledger: Ledger | null,
  ctx: AskContext,
): ThreadEntry[] {
  const { name } = ctx;
  const url = r.pull.url;
  const canonical = r.snapshot?.canonical?.comment;
  const claimed = new Set(
    winners(r.claims).flatMap((c) =>
      c.says.value.record !== null ? [c.says.value.record] : [],
    ),
  );
  const path = ctx.dispatcher === null ? "" : statePath(ctx.dispatcher);
  const comments = r.comments ?? [];
  return [
    ...claimEntries(r.claims, name, url, loggedRecords(r.rows)),
    ...localLaunchEntries(r.records, name, claimed, path),
    ...logEntries(r.rows, name, path),
    ...answerEntries(comments, name, url).filter(
      (e) =>
        !ledger?.parked.some((p) =>
          e.text.toLowerCase().startsWith(`answer ${p.key}:`.toLowerCase()),
        ) &&
        !r.keptAnswers.some((k) => {
          const key = /^answer (\S+):/i.exec(e.text)?.[1];
          return (
            key !== undefined &&
            k.record.url === e.record.url &&
            k.text.toLowerCase().startsWith(`${key.toLowerCase()}:`)
          );
        }),
    ),
    ...r.keptAnswers,
    ...parkAnswerEntries(r.parks, name),
    ...ledgerEntries(
      ledger,
      name,
      canonical === undefined ? url : commentUrl(url, canonical.id),
    ),
    ...announcementEntries(comments, r, ctx),
  ];
}

/** With `--thread`, the thread's own reads: the label requests on the timeline, and this machine's mailbox. */
async function threadReads(
  r: DriveReads,
  ctx: AskContext,
): Promise<ThreadEntry[]> {
  return [
    ...(await labelThread(ctx, r.pull.number, r.pull.url)),
    ...mailboxEntries(r.row, ctx),
  ];
}

/** The directives this machine's mailbox of the drive's working tree holds. */
function mailboxEntries(row: DriveRow | null, ctx: AskContext): ThreadEntry[] {
  const dir =
    row?.mailbox ?? (row?.worktree == null ? null : mailboxDir(row.worktree));
  if (dir === null) {
    ctx.reading.note({
      record: "drive-mailbox",
      read: false,
      local: true,
      detail: "no working tree on this machine holds the drive",
    });
    return [];
  }
  const read = readInboxMessages(dir, ctx.address.key);
  const ok = read.file.kind !== "unreadable";
  ctx.reading.note({
    record: "drive-mailbox",
    read: ok,
    local: true,
    ...(ok ? {} : { detail: `the mailbox ${inboxPath(dir)} does not read` }),
  });
  return read.messages
    .filter((m) => m.kind === "directive")
    .map((m) => ({
      at: m.ts,
      kind: "request" as const,
      from: m.from,
      to: ctx.name,
      text:
        m.kind === "directive"
          ? [m.command, m.target, m.body].filter(Boolean).join(" ")
          : "",
      record: { kind: "drive-mailbox", path: inboxPath(dir) },
      local: true as const,
    }));
}

/** A comment's fields back as the forge's object, for a reader that takes the forge's listing. */
function rawComment(c: CommentFields): Record<string, unknown> {
  return {
    id: c.id,
    body: c.body,
    user: { login: c.login },
    author_association: c.association,
    authorRepositoryWriter: c.authorRepositoryWriter,
    created_at: c.createdAt,
    updated_at: c.updatedAt,
  };
}

/** The comments of the pull request, read once and shared by every record the answer reads from them. */
async function commentsOf(
  ctx: AskContext,
  pr: number,
): Promise<{ raw: unknown[] | null; comments: CommentFields[] | null }> {
  const { reading, address } = ctx;
  const listed = await readComments(reading, address.repo, pr, ctx.login);
  for (const record of [
    "drive-ledger",
    "dispatch-launch-claim",
    "drive-merge-ready",
  ])
    reading.note({
      record,
      read: listed.ok,
      ...(listed.ok ? {} : { detail: listed.failure.reason }),
    });
  if (!listed.ok) return { raw: null, comments: null };
  return {
    raw: listed.value,
    comments: listed.value
      .map(commentFields)
      .filter((c): c is CommentFields => c !== null),
  };
}

/**
 * What one reading of a drive found, beside its answer: for `jig send`,
 * which checks a request against the same records before it writes.
 */
export interface DriveReading {
  parks: ParkAnswers | null;
  answer: StationAnswer;
  /** The pull request; `null` when the key names none. */
  pull: { doc: PullDoc; read: boolean } | null;
  /** Its comments; `null` when they did not read. */
  comments: CommentFields[] | null;
  /** The drive ledger, why it does not read, or `null` when there is none. */
  ledger: Ledger | string | null;
  ledgerCommentId: number | null;
  /** Why the current head of a pull request with no ledger is held from arming. */
  armHold: UnarmedHold | null;
  /** The drive as its own listing in a checkout here reads it. */
  row: DriveRow | null;
  /** This machine's launch records of the drive. */
  records: ReadRecord[];
  /** What this host shows of the driver of a running ledger only that ledger says runs; `null` otherwise. */
  presence: DriverPresence | null;
}

/** The operator action for a spent initial arm. */
export function armRecovery(hold: string, address: string): string {
  return `${hold}. After fixing the launch problem, run jig send ${address} rearm to request another attempt at this head`;
}

/** The `drive` station's answer. */
export async function askDrive(ctx: AskContext): Promise<StationAnswer> {
  return (await readDrive(ctx)).answer;
}

/** The `drive` station's answer, and the records it read. */
export async function readDrive(
  ctx: AskContext,
  mode: "diagnose" | "lock-only" = "diagnose",
): Promise<DriveReading> {
  const pull = await pullFor(ctx);
  if (pull.absent)
    return {
      answer: pull.answer,
      parks: null,
      pull: null,
      comments: null,
      ledger: null,
      ledgerCommentId: null,
      armHold: null,
      row: null,
      records: [],
      presence: null,
    };
  const { doc } = pull;
  const pr = doc.number;
  const { raw, comments } = await commentsOf(ctx, pr);
  const local = await dispatcherReads(
    ctx,
    (r) => isDrive(r.record) && r.record.pr === pr,
    `PR #${pr}`,
  );
  const reads: DriveReads = {
    keptAnswers: [],
    parks: null,
    pull: doc,
    comments,
    snapshot: comments === null ? null : snapshotFrom(comments, ctx.login),
    claims:
      raw === null
        ? []
        : sharedClaimsFrom(
            "drive",
            raw,
            { repo: ctx.address.repo, pr },
            ctx.login,
          ),
    records: local.records,
    rows: local.rows.filter((r) => r.stage !== "followup"),
    row: await localDriveRow(ctx.reading, ctx.checkout, pr, mode),
  };
  const ledger = ledgerOf(reads.snapshot);
  const claimAuthorityUnreadable = launchClaimUnverified(reads);
  const coordination = claimAuthorityUnreadable ? UNVERIFIED_CLAIM : ledger;
  const read = typeof coordination === "string" ? null : coordination;
  if (read !== null) reads.parks = await readParkAnswers(ctx, pr, read, raw);
  reads.keptAnswers = await keptAnswerEntries(ctx, pr, read, raw);
  const { state, detail } = pull.read
    ? stateOf(coordination, doc, reads.row)
    : {
        state: "unknown",
        detail:
          "the pull request did not read, so whether it is open, merged or closed is not known",
      };
  const presence = await runningPresence(read, doc, ledgerOnly(reads));
  const died = diedOf(presence);
  const holder = claimAuthorityUnreadable
    ? unverifiedHolder(reads)
    : liveHolder(reads, read, ctx, died);
  const armHold =
    pull.read &&
    doc.state === "OPEN" &&
    coordination === null &&
    holder === "none"
      ? unarmedHold(pr, doc.head, reads.records, reads.claims, ctx.host ?? "")
      : null;
  const base = await baseHeadOf(ctx, read, doc);
  const entries = recordEntries(reads, read, ctx);
  if (ctx.thread) entries.push(...(await threadReads(reads, ctx)));
  const answer: StationAnswer = {
    found: true,
    title: doc.title === "" ? null : doc.title,
    url: doc.url,
    holder,
    ...shownState(reads, read, holder, died, {
      open: pull.read && doc.state === "OPEN",
      state,
      detail,
    }),
    waitsOn: driveWait(reads, read, ctx, holder, {
      read: pull.read,
      base,
      presence,
      merge: await convergedWait(ctx, read, doc),
      unread: typeof ledger === "string",
      armHold,
    }),
    last: lastOf(reads),
    entries,
  };
  return {
    answer,
    parks: reads.parks,
    pull: { doc, read: pull.read },
    comments,
    ledger: coordination,
    ledgerCommentId: reads.snapshot?.canonical?.comment.id ?? null,
    armHold,
    row: reads.row,
    records: reads.records,
    presence,
  };
}

/** The drive's state and its words: stopped where its driver died or the local diagnosis shows it stopped, else as its ledger says (`stateOf`). */
function shownState(
  reads: DriveReads,
  ledger: Ledger | null,
  holder: Holder | "none",
  died: DriverPresence | null,
  read: { open: boolean; state: string; detail: string },
): { state: string; stateDetail: string } {
  const stopped =
    died !== null || (read.open && locallyStopped(reads.row, ledger, holder));
  const said =
    died === null
      ? [read.detail, ...diagnosticDetail(reads.row, ledger, holder)]
      : [diedDetail(died), read.detail];
  return {
    state: stopped ? "stopped" : read.state,
    stateDetail: [
      ...said,
      ...readyFailureCiHoldDetail(ledger),
      ...parkAnswerSummary(reads.parks),
    ].join("; "),
  };
}

/** The head of the pull request's base branch, which the classifier reads only for a ledger whose stop a conflict re-drives; noted in the sources. */
async function baseHeadOf(
  ctx: AskContext,
  ledger: Ledger | null,
  doc: PullDoc,
): Promise<PrFacts["base"]> {
  if (
    ledger === null ||
    doc.state !== "OPEN" ||
    !readsBaseHead(ledger, doc.mergeable)
  )
    return undefined;
  if (doc.baseRef === "")
    return { unreadable: "the forge reports no base branch for it" };
  const head = await readBranchHead(ctx.reading, ctx.address.repo, doc.baseRef);
  ctx.reading.note({
    record: "base-branch",
    read: head.ok,
    ...(head.ok ? {} : { detail: head.failure.reason }),
  });
  return head.ok ? { oid: head.value } : { unreadable: head.failure.reason };
}

/** What a drive whose driver this host shows ended waits on, beside why no dispatcher takes it over (`takeoverSettled`), if none does; `null` for any other drive. */
function diedWait(
  reads: DriveReads,
  ledger: Ledger | null,
  ctx: AskContext,
  facts: { base: PrFacts["base"]; presence: DriverPresence | null },
  holdFacts: HoldFacts,
): WaitsOn | null {
  const died = diedOf(facts.presence);
  if (died === null || ledger === null) return null;
  const spent = takeoverSettled(
    reads.pull,
    reads.records,
    reads.claims,
    ctx.host,
    ledger,
    parkReading(reads.parks),
    facts.base,
  );
  return goneDriverWait(died, spent, holdFacts.dispatched, ctx.name);
}

/** What a launch nobody can show running holds, by the ledger's own state. */
function ledgerHoldWait(
  reads: DriveReads,
  ledger: Ledger | null,
  holder: Holder | "none",
  facts: { base: PrFacts["base"]; unread: boolean },
  holdFacts: HoldFacts,
): WaitsOn | null {
  if (ledger === null)
    return heldStopWait(
      holder,
      facts.unread ? "unplaced" : "unarmed",
      false,
      "",
      holdFacts,
    );
  if (ledger.driver.state !== "running")
    return stoppedHoldWait(reads, ledger, holder, facts.base, holdFacts);
  return heldStopWait(
    holder,
    currentMs() - parseMs(ledger.driver.heartbeat) > stallThresholdMs()
      ? "silent"
      : "driven",
    true,
    ledger.driver.heartbeat,
    holdFacts,
  );
}

/** Select the station's wait after reconciling the current pull request and local diagnosis. */
function driveWait(
  reads: DriveReads,
  ledger: Ledger | null,
  ctx: AskContext,
  holder: Holder | "none",
  facts: {
    read: boolean;
    base: PrFacts["base"];
    presence: DriverPresence | null;
    merge: WaitsOn;
    unread: boolean;
    armHold: UnarmedHold | null;
  },
): WaitsOn {
  if (!facts.read)
    return {
      waiting:
        "the pull request could not be read; its head and CI hold are unknown",
    };
  const holdFacts = holdFactsOf(
    ctx.dispatches || current(reads.claims) !== null,
    reads,
  );
  if (reads.pull.state !== "OPEN") return closedWait(reads, holder, holdFacts);
  const died = diedWait(reads, ledger, ctx, facts, holdFacts);
  if (died !== null) return died;
  const running = ledgerHoldWait(reads, ledger, holder, facts, holdFacts);
  const diagnosis = driveHoldDiagnosis(
    reads,
    ledger,
    holder,
    facts.base,
    holdFacts,
    running,
  );
  if (diagnosis !== null) return diagnosis;
  if (ledger === null) {
    const hold = facts.armHold;
    if (hold?.kind === "armed")
      return personWait("re-arm", armRecovery(hold.why, ctx.name));
    return hold === null ? (running ?? "none") : { waiting: hold.why };
  }
  return waitsOnOf(ledger, reads, ctx, holder, facts.base, facts.merge);
}

function driveHoldDiagnosis(
  reads: DriveReads,
  ledger: Ledger | null,
  holder: Holder | "none",
  base: PrFacts["base"],
  holdFacts: HoldFacts,
  running: WaitsOn | null,
): WaitsOn | null {
  if (
    ledger !== null &&
    holdFacts.dispatched &&
    readyFailureCiHoldDetail(ledger).length > 0
  ) {
    const placed = placeLedger(ledger, reads, base);
    if (placed.class === "re-armable")
      return running ?? { waiting: placed.why };
  }
  return diagnosticWait(reads.row, ledger, reads.pull, holder, running);
}

/** A stopped ledger's stranded launch, read only where a local CI-hold diagnosis would otherwise answer first: it takes the same precedence as a running ledger's. */
function stoppedHoldWait(
  reads: DriveReads,
  ledger: Ledger | null,
  holder: Holder | "none",
  base: PrFacts["base"],
  holdFacts: HoldFacts,
): WaitsOn | null {
  const diagnosis = reads.row?.doctor?.ciHold;
  if (
    ledger === null ||
    ledger.driver.state === "running" ||
    diagnosis === undefined ||
    diagnosis.held === false
  )
    return null;
  const placed = placeLedger(ledger, reads, base);
  return heldStopWait(
    holder,
    placed.class,
    false,
    ledger.driver.heartbeat,
    holdFacts,
  );
}
