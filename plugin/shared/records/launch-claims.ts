/**
 * The two kinds of claim the shared records publish on the forge, as kinds of
 * the forge-claims module (`forge-claims.ts`), and what each says as a shared
 * record (`shared.ts`).
 *
 * **The follow-up marker** (`dispatch-followup`) claims a merged pull
 * request's follow-up. A dispatcher posts one naming its launch record and
 * its host before it starts the follow-up's session, and writes the
 * follow-up's answer onto it (`outcome: done|failed`) once the launch record
 * ends; a follow-up a person runs posts one saying so (`run: manual`) and
 * marks it `outcome: done` once its last act succeeded.
 *
 *   <!-- jig-dispatch-followup -->
 *   <!-- jig-dispatch-followup-data
 *   {"kind":"dispatch-followup","v":2,"key":"followup",…,"pr":<PR>,"run":"tick","record":"<id>","host":"<host>"}
 *   -->
 *   jig dispatch follow-up · record: <id>
 *
 * A marker in an earlier form still reads: version 1, whose key was the pull
 * request's number, and the line form written before the envelope, whose
 * second line is `jig dispatch follow-up · record: <id>` or
 * `jig dispatch follow-up · run: manual · outcome: running|done`. A pull
 * request has one follow-up, so a marker whose record does not read still
 * claims it and holds against every later one, until a person settles it; a
 * GitHub App bot's marker is weighed the same, though no credential can
 * verify its author.
 *
 * **The launch claim** (`dispatch-launch-claim`) claims one launch of a pull
 * request's drive: a re-arm, a re-drive, an arm or a takeover. Its key is
 * `drive`, its generation the attempt it claims, and its record names the
 * action, the claiming host's launch record, the host, whether that host owns
 * the repository, the ledger facts the launch acts on and, for a re-drive,
 * the change it re-drives. Its host writes the launch's end onto it (`end`):
 * the exit, or why it died, with who wrote the run's closing report (`by`,
 * `none` when it left none) and the report's `cause` when it named one,
 * never the report's own text, which stays on that host. A follow-up
 * marker's answer carries the same two beside its outcome.
 *
 *   <!-- jig-dispatch-launch-claim -->
 *   <!-- jig-dispatch-launch-claim-data
 *   {"kind":"dispatch-launch-claim","v":1,"key":"drive","generation":<n>,…,"pr":<PR>,"action":"rearm","record":"<id>","host":"<host>","facts":"…"}
 *   -->
 *   jig dispatch launch · rearm · record: <id> · host: <host>
 *
 * The host a claim names is a digest of the claiming dispatcher's database
 * instance (`dispatch/lib/shared-launches.ts`): a public comment names no
 * machine, and the host that made a claim recognises it as its own.
 */
import { sharedReleaseTags } from "./release-tags.ts";
import { decodeMarker } from "./envelope.ts";
import {
  FOLLOWUP_OUTCOMES,
  type FollowupPayload,
  isFollowupRun,
  isOutcomeOf,
  type ManualOutcome,
  type TickOutcome,
} from "./followup-values.ts";
import type { ClaimDraft, ClaimKind, ClaimRecord } from "./forge-claims.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import type {
  ClaimSays,
  ForgeSharedStage,
  LaunchDraft,
  LaunchEnd,
  PullLaunchDraft,
} from "./shared.ts";
import { parseMs } from "../time.ts";
import {
  REPORT_CAUSES,
  REPORT_WRITERS,
  type ReportCause,
  type ReportWriter,
} from "../closing-report.ts";
import { matches, s } from "../shapes.ts";
import { FOLLOWUP_RUN_SHAPE } from "./followup-shapes.ts";
import {
  LAUNCH_ATTEMPT_SHAPE,
  LAUNCH_END_SHAPE,
  type LAUNCH_END_STATE_SHAPES,
  LAUNCH_END_TIME_SHAPE,
  LAUNCH_PAYLOAD_FIELDS,
  LAUNCH_PAYLOAD_SHAPE,
  LAUNCH_RECORD_ID_PATTERN,
} from "./forge-claim-shapes.ts";

/** The shape of a dispatcher's launch record id (`dispatch/lib/launches.ts`). */
export const LAUNCH_RECORD_ID = new RegExp(LAUNCH_RECORD_ID_PATTERN);

export const FOLLOWUP_MARKER = "<!-- jig-dispatch-followup -->";
/** The follow-up marker's kind in the records registry. */
export const FOLLOWUP_KIND = "dispatch-followup";
/** The version of the follow-up marker's record this version writes. */
export const FOLLOWUP_VERSION = 2;
/** What a follow-up marker claims: the one follow-up of the pull request it is on. */
export const FOLLOWUP_KEY = "followup";
const FOLLOWUP_DATA = "jig-dispatch-followup-data";

export const LAUNCH_MARKER = "<!-- jig-dispatch-launch-claim -->";
/** The launch claim's kind in the records registry. */
const LAUNCH_KIND = "dispatch-launch-claim";
/** What a launch claim claims: a launch of the drive of the pull request it is on. */
export const DRIVE_KEY = "drive";
const LAUNCH_DATA = "jig-dispatch-launch-claim-data";

const isText = (v: unknown): v is string => typeof v === "string";
const isTime = (v: unknown): v is string =>
  isText(v) && Number.isFinite(parseMs(v));
const isRecordId = (v: unknown): v is string =>
  isText(v) && LAUNCH_RECORD_ID.test(v);
const textOrNull = (v: unknown): string | null =>
  isText(v) && v !== "" ? v : null;
const flagOrNull = (v: unknown): boolean | null =>
  typeof v === "boolean" ? v : null;

/** Why each end state's form does not read, when an end in that state does not fit it. */
const END_STATE_FAULTS = {
  died: "its end reason or execution evidence does not read",
  ended: "its end's exit or outcome does not read",
} as const satisfies Record<keyof typeof LAUNCH_END_STATE_SHAPES, string>;

/**
 * Why a launch's end as written is not one, or `null` when it is: it fits
 * `LAUNCH_END_SHAPE`, and otherwise the reason names the part that does not.
 */
function endFault(end: unknown): string | null {
  if (end === undefined || matches(LAUNCH_END_SHAPE, end)) return null;
  if (!matches(LAUNCH_END_TIME_SHAPE, end)) return "its end has no time";
  const { state } = end as Record<string, unknown>;
  return typeof state === "string" && Object.hasOwn(END_STATE_FAULTS, state)
    ? END_STATE_FAULTS[state as keyof typeof END_STATE_FAULTS]
    : "its end is neither ended nor died";
}

/** The closing report's writer and cause a launch's end carries, those that read; none on an older end. */
function reportOfEnd(e: Record<string, unknown>): {
  by?: ReportWriter;
  cause?: ReportCause;
} {
  return {
    ...((REPORT_WRITERS as readonly unknown[]).includes(e.by)
      ? { by: e.by as ReportWriter }
      : {}),
    ...((REPORT_CAUSES as readonly unknown[]).includes(e.cause)
      ? { cause: e.cause as ReportCause }
      : {}),
  };
}

/** A launch's end as written; `null` when it has none. */
function endOf(end: unknown): LaunchEnd | null {
  if (endFault(end) !== null || end === undefined) return null;
  const e = end as Record<string, unknown>;
  if (e.state === "died")
    return {
      state: "died",
      at: String(e.at),
      reason: String(e.reason),
      ...(e.executed === false ? { executed: false as const } : {}),
    };
  return {
    state: "ended",
    at: String(e.at),
    exit: (e.exit as number | null) ?? null,
    outcome: (e.outcome as TickOutcome | null | undefined) ?? null,
    ...reportOfEnd(e),
  };
}

/** The closing report's writer and cause, as an end or a marker's payload carries them. */
function writtenReport(end: LaunchEnd): Record<string, unknown> {
  if (end.state !== "ended") return {};
  return {
    ...(end.by === undefined ? {} : { by: end.by }),
    ...(end.cause === undefined ? {} : { cause: end.cause }),
  };
}

/** A launch's end as a claim's payload holds it. */
function writtenEnd(end: LaunchEnd): Record<string, unknown> {
  return end.state === "died"
    ? {
        state: "died",
        at: end.at,
        reason: end.reason,
        ...(end.executed === false ? { executed: false } : {}),
      }
    : {
        state: "ended",
        at: end.at,
        exit: end.exit,
        outcome: end.outcome,
        ...writtenReport(end),
      };
}

/** The end a person reads on the claim's last line. */
function endLine(end: LaunchEnd | null): string {
  if (end === null) return "";
  if (end.state === "died") return ` · died: ${end.reason}`;
  const cause = end.cause === undefined ? "" : ` · cause: ${end.cause}`;
  if (end.outcome !== null) return ` · outcome: ${end.outcome}${cause}`;
  return ` · ended ${end.exit === null ? "on a signal" : `exit ${end.exit}`}${cause}`;
}

// ---------------------------------------------------------------- follow-up

const NOT_A_RUN = "its record is neither a tick's nor a manual run's";

/**
 * Why a record's run is not a tick's or a manual run's, or `null`. A tick's
 * marker carries no outcome, or one of the tick's; a manual run's always
 * carries one of its own.
 */
function runFault(payload: Record<string, unknown>): string | null {
  if (matches(FOLLOWUP_RUN_SHAPE, payload)) return null;
  const { run, record, outcome } = payload;
  if (!isFollowupRun(run)) return NOT_A_RUN;
  if (run === "manual")
    return isOutcomeOf("manual", outcome) ? null : NOT_A_RUN;
  if (!isRecordId(record)) return NOT_A_RUN;
  return outcome === undefined || isOutcomeOf("tick", outcome)
    ? null
    : `its tick's outcome is not one of ${Object.keys(FOLLOWUP_OUTCOMES.tick).join(", ")}`;
}

/** Why a read record is not a follow-up claim on `target`, or `null` when it is one. */
function followupFault(
  r: ClaimRecord,
  target: { number: number } | null,
): string | null {
  if (!r.legacy && r.key !== FOLLOWUP_KEY)
    return `its record claims ${JSON.stringify(r.key)}, not the follow-up`;
  if (!r.legacy && target !== null && r.payload.pr !== target.number)
    return `its record names pull request #${String(r.payload.pr)}`;
  if (
    r.payload.owner === false &&
    Object.hasOwn(r.payload, "releaseTags") &&
    sharedReleaseTags(r.payload.releaseTags) === undefined
  )
    return "its release tag handoff is malformed";
  return runFault(r.payload);
}

function legacyRecord(
  payload: Record<string, unknown>,
  at = "",
): Outcome<ClaimRecord, "unreadable"> {
  return ok({ key: FOLLOWUP_KEY, at, payload, legacy: true });
}

/** A marker of version 1, whose key was its pull request's number. */
function versionOne(
  body: string,
  target: { number: number } | null,
): Outcome<ClaimRecord, "unreadable"> {
  const read = decodeMarker(body, FOLLOWUP_DATA, FOLLOWUP_KIND);
  if (!read.ok)
    return failed(
      "unreadable",
      `its record does not read: ${read.failure.reason}`,
    );
  const { envelope, payload } = read.value;
  if (target !== null && envelope.key !== String(target.number))
    return failed(
      "unreadable",
      `its record names pull request #${envelope.key}`,
    );
  return legacyRecord(payload, envelope.at);
}

/** A marker in a form written before this version's: version 1, or the line form. */
function legacyMarker(
  body: string,
  target: { number: number } | null,
): Outcome<ClaimRecord, "unreadable"> {
  const line = body.split("\n")[1]?.trim() ?? "";
  if (line === `<!-- ${FOLLOWUP_DATA}`) return versionOne(body, target);
  const tick = /^jig dispatch follow-up · record: (\S+)$/.exec(line);
  if (tick !== null) return legacyRecord({ run: "tick", record: tick[1] });
  const manual =
    /^jig dispatch follow-up · run: manual · outcome: (running|done)$/.exec(
      line,
    );
  if (manual !== null)
    return legacyRecord({ run: "manual", outcome: manual[1] });
  return failed(
    "unreadable",
    `its body does not read as a marker: ${JSON.stringify(line.slice(0, 80))}`,
  );
}

/** The follow-up marker as a kind of forge claim. */
export const FOLLOWUP_CLAIM: ClaimKind = {
  name: FOLLOWUP_KIND,
  opens: FOLLOWUP_MARKER,
  data: `<!-- ${FOLLOWUP_DATA}`,
  onlyKey: FOLLOWUP_KEY,
  shape: followupFault,
  legacy: legacyMarker,
};

/** Who posts a marker, on which pull request, and when; a tick's names its host. */
export interface MarkerPost {
  pr: number;
  writer: ClaimDraft["writer"];
  at?: string;
  host?: string;
  owner?: boolean;
}

function markerClaim(
  post: MarkerPost,
  run: FollowupPayload,
  line: string,
): ClaimDraft {
  return {
    key: FOLLOWUP_KEY,
    writer: post.writer,
    ...(post.at === undefined ? {} : { at: post.at }),
    payload: { pr: post.pr, ...run },
    text: `jig dispatch follow-up · ${line}`,
  };
}

/** A tick's claim, naming the launch record it starts the follow-up under, its host, and the follow-up's answer once it ended. */
export function tickClaim(
  record: string,
  post: MarkerPost,
  outcome: TickOutcome | null = null,
): ClaimDraft {
  return markerClaim(
    post,
    {
      run: "tick",
      record,
      ...(post.host === undefined ? {} : { host: post.host }),
      ...(post.owner === undefined ? {} : { owner: post.owner }),
      ...(outcome === null ? {} : { outcome }),
    },
    `record: ${record}${outcome === null ? "" : ` · outcome: ${outcome}`}`,
  );
}

/** A manual run's claim, carrying its own outcome. */
export function manualClaim(done: boolean, post: MarkerPost): ClaimDraft {
  const outcome: ManualOutcome = done ? "done" : "running";
  return markerClaim(
    post,
    { run: "manual", outcome },
    `run: manual · outcome: ${outcome}`,
  );
}

/**
 * A follow-up's answer as its marker carries it: the answer a tick's host
 * wrote, or a manual run's `done`, which reads as a tick's; a manual run
 * still `running` has none.
 */
function followupEnd(p: Record<string, unknown>): LaunchEnd | null {
  if (!isOutcomeOf("tick", p.outcome)) return null;
  const at = isTime(p.endedAt) ? p.endedAt : "";
  const tags = sharedReleaseTags(p.releaseTags);
  return {
    state: "ended",
    at,
    exit: null,
    outcome: p.outcome,
    ...(tags === undefined ? {} : { releaseTags: tags }),
    ...reportOfEnd(p),
  };
}

/** What a follow-up marker's record says as a shared record. */
function followupSays(r: ClaimRecord, pr: number): ClaimSays {
  const p = r.payload;
  const manual = p.run === "manual";
  return {
    pr,
    attempt: 1,
    at: r.at,
    run: manual ? "manual" : "tick",
    action: "followup",
    record: manual ? null : String(p.record),
    host: textOrNull(p.host),
    owner: flagOrNull(p.owner),
    facts: null,
    change: null,
    conflictStop: false,
    end: followupEnd(p),
    legacy: r.legacy,
  };
}

// ------------------------------------------------------------------- launch

/**
 * What a launch claim's payload says when one of its fields does not fit its
 * shape (`LAUNCH_PAYLOAD_FIELDS`), in the order the reader reports the first;
 * the end's reason is `endFault`'s.
 */
const LAUNCH_FIELD_FAULTS = {
  action: "its action is neither a re-arm nor a takeover",
  record: "it names no launch record",
  host: "it names no host",
  facts: "it names no ledger facts",
  change: "its change is not text",
  earlier: "its earlier changes are not a list of text",
  owner: "its owner is neither true nor false",
} as const satisfies Partial<
  Record<keyof typeof LAUNCH_PAYLOAD_FIELDS, string>
>;

/** Each field's shape on its own, as the object around it reads it: absent where it is optional. */
const LAUNCH_FIELD_CHECKS = Object.entries(LAUNCH_FIELD_FAULTS).map(
  ([name, fault]) => ({
    fits: s.object({
      [name]: LAUNCH_PAYLOAD_FIELDS[name as keyof typeof LAUNCH_FIELD_FAULTS],
    }),
    fault,
  }),
);

/**
 * Why a launch claim's payload does not read, or `null` when it fits
 * `LAUNCH_PAYLOAD_SHAPE`: the first field that does not, else its end.
 */
function payloadFault(p: Record<string, unknown>): string | null {
  if (matches(LAUNCH_PAYLOAD_SHAPE, p)) return null;
  const field = LAUNCH_FIELD_CHECKS.find((c) => !matches(c.fits, p));
  return (
    field?.fault ?? endFault(p.end) ?? "its record does not read as a launch"
  );
}

/** Why a read record is not a launch claim on `target`, or `null` when it is one. */
function launchFault(
  r: ClaimRecord,
  target: { number: number } | null,
): string | null {
  if (r.key !== DRIVE_KEY)
    return `its record claims ${JSON.stringify(r.key)}, not a drive's launch`;
  if (!matches(LAUNCH_ATTEMPT_SHAPE, r.generation))
    return "its record names no attempt";
  if (target !== null && r.payload.pr !== target.number)
    return `its record names pull request #${String(r.payload.pr)}`;
  return payloadFault(r.payload);
}

/** The launch claim as a kind of forge claim. A trusted one that does not read is reported, and holds nothing it could not name. */
export const LAUNCH_CLAIM: ClaimKind = {
  name: LAUNCH_KIND,
  opens: LAUNCH_MARKER,
  data: `<!-- ${LAUNCH_DATA}`,
  shape: launchFault,
};

/** A launch claim's payload, from the draft. */
function launchPayload(draft: LaunchDraft): Record<string, unknown> {
  return {
    pr: draft.pr ?? null,
    action: draft.action,
    record: draft.record,
    host: draft.host,
    ...(draft.owner === null ? {} : { owner: draft.owner }),
    facts: draft.facts ?? "",
    ...(draft.change == null ? {} : { change: draft.change }),
    ...(draft.earlier === undefined || draft.earlier.length === 0
      ? {}
      : { earlier: draft.earlier }),
    ...(draft.conflictStop === true ? { conflictStop: true } : {}),
  };
}

/** The claim a drive's launch posts for attempt `attempt`. */
export function launchClaim(
  draft: LaunchDraft,
  attempt: number,
  at?: string,
): ClaimDraft {
  return {
    key: DRIVE_KEY,
    generation: attempt,
    writer: draft.writer,
    ...(at === undefined ? {} : { at }),
    payload: launchPayload(draft),
    text: `jig dispatch launch · ${draft.action} · record: ${String(draft.record)} · host: ${String(draft.host)}`,
  };
}

/** What a launch claim's record says as a shared record. */
function launchSays(r: ClaimRecord, pr: number): ClaimSays {
  const p = r.payload;
  return {
    pr,
    attempt: r.generation ?? 0,
    at: r.at,
    run: "tick",
    action: p.action as "rearm" | "takeover",
    record: String(p.record),
    host: String(p.host),
    owner: flagOrNull(p.owner),
    facts: String(p.facts),
    change: textOrNull(p.change),
    ...(Array.isArray(p.earlier) ? { earlier: p.earlier.filter(isText) } : {}),
    conflictStop: p.conflictStop === true,
    end: endOf(p.end),
    legacy: r.legacy,
  };
}

// ------------------------------------------------------------------- both

/** The claim kind a stage publishes. */
export function kindOf(stage: ForgeSharedStage): ClaimKind {
  return stage === "drive" ? LAUNCH_CLAIM : FOLLOWUP_CLAIM;
}

/** What a claim record of `stage` on pull request `pr` says as a shared record. */
export function saysOf(
  stage: ForgeSharedStage,
  r: ClaimRecord,
  pr: number,
): ClaimSays {
  return stage === "drive" ? launchSays(r, pr) : followupSays(r, pr);
}

/** A draft as the claim the stage posts. */
export function draftClaim(
  draft: PullLaunchDraft,
  attempt: number,
): ClaimDraft {
  if (draft.stage === "drive") return launchClaim(draft, attempt);
  const post: MarkerPost = {
    pr: draft.pr,
    writer: draft.writer,
    ...(draft.host === null ? {} : { host: draft.host }),
    ...(draft.owner === null ? {} : { owner: draft.owner }),
  };
  return draft.run === "manual"
    ? manualClaim(false, post)
    : tickClaim(String(draft.record), post);
}

/**
 * The claim `r` on pull request `pr` rewritten with the launch's end, keeping
 * its key, attempt, time and payload, and its writer where it named one
 * (`writer` otherwise). A follow-up marker that names no host (posted before
 * markers named theirs) takes `host`, the host ending it.
 */
export function endedClaim(
  stage: ForgeSharedStage,
  r: ClaimRecord,
  pr: number,
  end: LaunchEnd,
  writer: ClaimDraft["writer"],
  host?: string,
): ClaimDraft {
  const keep = {
    key: stage === "drive" ? DRIVE_KEY : FOLLOWUP_KEY,
    ...(stage === "drive" && r.generation !== undefined
      ? { generation: r.generation }
      : {}),
    writer: r.writer ?? writer,
    ...(r.at === "" ? {} : { at: r.at }),
  };
  const p: Record<string, unknown> = { ...r.payload, pr };
  if (stage === "drive")
    return {
      ...keep,
      payload: { ...p, end: writtenEnd(end) },
      text: `jig dispatch launch · ${String(p.action)} · record: ${String(p.record)} · host: ${String(p.host)}${endLine(end)}`,
    };
  if (p.run === "manual")
    return {
      ...keep,
      payload: { pr, run: "manual", outcome: "done" },
      text: "jig dispatch follow-up · run: manual · outcome: done",
    };
  const outcome =
    end.state === "ended" && end.outcome !== null ? end.outcome : "failed";
  return {
    ...keep,
    payload: {
      ...p,
      ...(p.host === undefined && host !== undefined ? { host } : {}),
      outcome,
      endedAt: end.at,
      ...(end.state === "ended" && end.releaseTags !== undefined
        ? { releaseTags: end.releaseTags }
        : {}),
      ...writtenReport(end),
    },
    text: `jig dispatch follow-up · record: ${String(p.record)} · outcome: ${outcome}`,
  };
}
