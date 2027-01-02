/**
 * The follow-up marker (`dispatch-followup`) as a kind of the forge-claims
 * module (`forge-claims.ts`), and what it says as a shared record
 * (`shared.ts`).
 *
 * The marker claims a merged pull request's follow-up. A follow-up a person
 * runs posts one saying so (`run: manual`) and marks it `outcome: done` once
 * its last act succeeded. A dispatcher's tick posted one naming its launch
 * record (`run: tick`) and wrote the follow-up's answer onto it
 * (`outcome: done|failed`); such a marker still reads and holds the follow-up
 * like any other.
 *
 *   <!-- jig-dispatch-followup -->
 *   <!-- jig-dispatch-followup-data
 *   {"kind":"dispatch-followup","v":2,"key":"followup",…,"pr":<PR>,"run":"manual","outcome":"running"}
 *   -->
 *   jig dispatch follow-up · run: manual · outcome: running
 *
 * A marker in an earlier form still reads: version 1, whose key was the pull
 * request's number, and the line form written before the envelope, whose
 * second line is `jig dispatch follow-up · record: <id>` or
 * `jig dispatch follow-up · run: manual · outcome: running|done`. A pull
 * request has one follow-up, so a marker whose record does not read still
 * claims it and holds against every later one, until a person settles it; a
 * GitHub App bot's marker is weighed the same, though no credential can
 * verify its author.
 */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { matches } from "../../../../../plugin/shared/shapes.ts";
import { decodeMarker } from "../../../../../plugin/shared/records/envelope.ts";
import { FOLLOWUP_RUN_SHAPE } from "../../../../../plugin/shared/records/followup-shapes.ts";
import {
  FOLLOWUP_OUTCOMES,
  isFollowupRun,
  isOutcomeOf,
} from "../../../../../plugin/shared/records/followup-values.ts";
import type { ClaimDraft, ClaimKind, ClaimRecord } from "./forge-claims.ts";
import { sharedReleaseTags } from "../../../../../plugin/shared/records/release-tags.ts";
import type { ClaimSays } from "./shared.ts";

export const FOLLOWUP_MARKER = "<!-- jig-dispatch-followup -->";
/** The follow-up marker's kind in the records registry. */
export const FOLLOWUP_KIND = "dispatch-followup";
/** What a follow-up marker claims: the one follow-up of the pull request it is on. */
export const FOLLOWUP_KEY = "followup";
const FOLLOWUP_DATA = "jig-dispatch-followup-data";

/** The shape of a launch record id a tick's marker names. */
const LAUNCH_RECORD_ID = /^\d{8}T\d{6}Z-[a-f\d]{8}$/;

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
  if (typeof record !== "string" || !LAUNCH_RECORD_ID.test(record))
    return NOT_A_RUN;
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

/** A person's run's marker on `pr`, carrying its own outcome. */
export function manualClaim(
  pr: number,
  writer: ClaimDraft["writer"],
  done = false,
): ClaimDraft {
  const outcome = done ? "done" : "running";
  return {
    key: FOLLOWUP_KEY,
    writer,
    payload: { pr, run: "manual", outcome },
    text: `jig dispatch follow-up · run: manual · outcome: ${outcome}`,
  };
}

/** What a follow-up marker's record says as a shared record. */
export function saysOf(r: ClaimRecord, pr: number): ClaimSays {
  const p = r.payload;
  const manual = p.run === "manual";
  return {
    pr,
    at: r.at,
    run: manual ? "manual" : "tick",
    record: manual ? null : String(p.record),
    // A manual run's `done` reads as a tick's answer; one still `running` has none.
    ended: isOutcomeOf("tick", p.outcome),
    legacy: r.legacy,
  };
}

/**
 * The marker `r` on pull request `pr` rewritten as done, keeping its key,
 * time and writer where it named one (`writer` otherwise).
 */
export function doneClaim(
  r: ClaimRecord,
  pr: number,
  writer: ClaimDraft["writer"],
): ClaimDraft {
  return {
    ...manualClaim(pr, r.writer ?? writer, true),
    ...(r.at === "" ? {} : { at: r.at }),
  };
}
