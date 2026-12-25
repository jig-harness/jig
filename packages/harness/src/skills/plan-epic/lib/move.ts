/**
 * Moving a not-started child out of an epic, to a follow-up epic or the
 * backlog (ADR-0031). A move is always an approval row, whatever
 * `plan_epic.scope` says. Apply runs it in an order a rerun can finish and
 * never repeats:
 *
 * 1. recheck that the child has not started (state, claim, pull request);
 * 2. the record on the original epic, which names the child, the reason, the
 *    destination and the approved digest, and carries a token that is the
 *    same on every run for the same move;
 * 3. for a new follow-up epic, find the one a previous run filed (it carries
 *    the token) and file one only when none exists;
 * 4. the `related` relations: the follow-up epic and the child each to the
 *    original epic;
 * 5. the reparenting, last: the write that stops the row regenerating, as a
 *    closure's state change does.
 *
 * Nothing here makes a follow-up epic the original's child or the child the
 * original's parent: the follow-up is linked with `related` only.
 */

import { createHash } from "node:crypto";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { DriftError } from "./drift.ts";
import {
  isTerminal,
  type MoveTarget,
  type Plan,
  type Row,
  type Snapshot,
} from "./model.ts";
import { followUpTypeOf } from "./plan-moves.ts";
import {
  destinationState,
  markerLine,
  movesMarkers,
  recordState,
  type TimedMoveMarker,
} from "./move-record.ts";
import { isNotStarted } from "./scope.ts";
import type { PlanEpicScope } from "./settings.ts";
import type { StartEvidence } from "./start-evidence.ts";
import type { PlanTracker } from "./tracker-read.ts";

type MoveOp = Extract<Row["op"], { op: "move" }>;

/** A move apply refuses before it writes anything for it: the child may have started, or the destination is unusable. */
export class MoveRefusedError extends DriftError {}

/** What names a destination in a row key and in the move's token. */
function moveDescriptor(to: MoveTarget): string {
  if ("epic" in to) return `epic:${to.epic}`;
  if ("newEpic" in to) return `new:${to.newEpic.title}`;
  return "backlog";
}

/** The token every record and follow-up epic of one move carries, the same on every run. */
export function moveToken(epic: string, issue: string, to: MoveTarget): string {
  const hash = createHash("sha256")
    .update(`${epic}|${issue}|${moveDescriptor(to)}`)
    .digest("hex")
    .slice(0, 12);
  return `plan-epic-move-${hash}`;
}

/** One approval row per move of a child that is still in the epic. A new follow-up epic's type is the mapping's, where the settings fix one. */
export function moveRows(
  snap: Snapshot,
  plan: Plan,
  scope: PlanEpicScope,
): Row[] {
  const rows: Row[] = [];
  for (const m of plan.moves ?? []) {
    const child = snap.children.find((c) => c.identifier === m.issue);
    if (!child || isTerminal(child.state)) continue;
    const type =
      "newEpic" in m.to
        ? followUpTypeOf(snap, scope, m.to.newEpic.type)
        : undefined;
    const to: MoveTarget =
      "newEpic" in m.to
        ? {
            newEpic: {
              title: m.to.newEpic.title,
              ...(type === undefined ? {} : { type }),
            },
          }
        : m.to;
    rows.push({
      key: `move:${m.issue}:${moveDescriptor(to)}`,
      needsApproval: true,
      op: { op: "move", issue: m.issue, sign: m.sign, reason: m.reason, to },
    });
  }
  return rows;
}

/** The destination in a sentence. */
export function describeTarget(to: MoveTarget): string {
  if ("epic" in to) return `follow-up epic ${to.epic}`;
  if ("newEpic" in to)
    return `a new follow-up epic "${to.newEpic.title}"${to.newEpic.type === undefined ? "" : ` (type ${to.newEpic.type})`}, filed unassigned`;
  return "the backlog, with no parent";
}

/** What apply needs besides the tracker: the approved digest and the check that a child has not started. */
export interface MoveRun {
  digest: string;
  startEvidence: StartEvidence | undefined;
}

/** Refuse the move, writing nothing for it, unless the child has not started: its state from a fresh read, and no claim or pull request. */
export async function assertNotStarted(
  tracker: PlanTracker,
  key: string,
  run: MoveRun,
): Promise<void> {
  const fresh = await tracker.poolIssue(key);
  if (fresh === null)
    throw new MoveRefusedError(
      `${key} can no longer be read; nothing was written for its move`,
    );
  if (!isNotStarted(fresh.state))
    throw new MoveRefusedError(
      `${key} has started (${fresh.state.name}); nothing was written for its move`,
    );
  if (run.startEvidence === undefined)
    throw new MoveRefusedError(
      `${key}: no check for a claim or a pull request is available, so its move is refused; nothing was written for it`,
    );
  const why = await run.startEvidence(key);
  if (why !== null)
    throw new MoveRefusedError(
      `${key} may have started (${why}); nothing was written for its move`,
    );
}

/** The record the original epic keeps of an approved move being carried out: a marker a rerun reads, and a sentence a person reads. */
export function recordBody(snap: Snapshot, o: MoveOp, run: MoveRun): string {
  const token = moveToken(snap.epic.identifier, o.issue, o.to);
  return [
    markerLine({ issue: o.issue, digest: run.digest, to: o.to, token }),
    `**/jig:plan-epic is carrying out an approved move of ${o.issue} out of this epic** (${token})`,
    "",
    `- Why: ${o.reason} (${o.sign})`,
    `- Where it goes: ${describeTarget(o.to)}`,
    `- A person approved it with digest \`${run.digest}\`. ${o.issue} stays \`related\` to this epic, and the epic's acceptance review judges the scope that remains. A later comment with this reference says if the move was refused before ${o.issue} was reparented.`,
  ].join("\n");
}

/** The comment that withdraws the record when the move was refused after it was posted. */
export function retractionBody(snap: Snapshot, o: MoveOp, why: string): string {
  const token = moveToken(snap.epic.identifier, o.issue, o.to);
  return [
    markerLine({ token, retracted: true }),
    `**/jig:plan-epic did not move ${o.issue}** (${token}): ${why}. It is still a child of this epic.`,
  ].join("\n");
}

/** The comment that records the follow-up epic a move filed, so a rerun finds it first. */
export function destinationBody(
  epic: string,
  token: string,
  filed: string,
): string {
  return [
    markerLine({ token, destination: filed }),
    `The follow-up epic for this move out of ${epic} is ${filed} (${token}).`,
  ].join("\n");
}

const MAX_SEARCH_HITS = 20;

/** The opening line of a follow-up epic the planner files. */
function followUpOpening(epic: string): string {
  return `A follow-up epic for work moved out of ${epic} (`;
}

/** The line a filed follow-up epic's description carries for its move. */
function followUpReference(epic: string, token: string): string {
  return `The record of the move is on ${epic}. Move reference: ${token}`;
}

/** The description of a new follow-up epic: the planner's own words, so a rerun adopts only the one it filed. */
function followUpDescription(
  epic: string,
  title: string,
  token: string,
): string {
  return [
    `${followUpOpening(epic)}${title}), whose designed scope does not need it. It is filed without a priority and unassigned: a person sets its priority and decides when it starts.`,
    "",
    followUpReference(epic, token),
  ].join("\n");
}

type LoadedIssue = Awaited<ReturnType<PlanTracker["getIssue"]>>;

/** Whether a loaded issue carries the epic type, label, and exact move reference line. */
function hasRecordedReference(
  issue: LoadedIssue,
  snap: Snapshot,
  token: string,
): boolean {
  return (
    issue?.isEpic === true &&
    issue.labels.includes(snap.settings.epicLabel) &&
    issue.description
      .split("\n")
      .includes(followUpReference(snap.epic.identifier, token))
  );
}

/** Why an already-recorded destination cannot be reused, or `null` when it is still a valid epic carrying the move reference. */
function whyRecordedInvalid(
  issue: LoadedIssue,
  snap: Snapshot,
  token: string,
): string | null {
  if (issue === null) return "cannot be read";
  if (issue.isEpic !== true) return "is not an epic";
  if (!issue.labels.includes(snap.settings.epicLabel))
    return `lacks label ${snap.settings.epicLabel}`;
  if (
    !issue.description
      .split("\n")
      .includes(followUpReference(snap.epic.identifier, token))
  )
    return "lacks the move reference line";
  return null;
}

/** Whether `key` is the follow-up epic the move filed: an epic label, the planner's opening and the reference line, not just the token a comment prints. */
async function filedFor(
  tracker: PlanTracker,
  key: string,
  snap: Snapshot,
  token: string,
): Promise<boolean> {
  const epic = snap.epic.identifier;
  if (key === epic) return false;
  const issue = await tracker.getIssue(key);
  return (
    hasRecordedReference(issue, snap, token) &&
    issue?.description.startsWith(followUpOpening(epic)) === true
  );
}

/** The follow-up epic an earlier run filed: the key recorded on the epic, else one linked to the epic, else one found by the token. */
async function findFollowUp(
  tracker: PlanTracker,
  snap: Snapshot,
  token: string,
  recorded: string | null,
): Promise<string | null> {
  const epic = snap.epic.identifier;
  if (recorded !== null) {
    if (recorded === epic)
      throw new MoveRefusedError(
        `recorded destination ${recorded} for move ${token} is the original epic itself; refusing to adopt it or file a duplicate`,
      );
    const issue = await tracker.getIssue(recorded);
    const why = whyRecordedInvalid(issue, snap, token);
    if (why !== null)
      throw new MoveRefusedError(
        `recorded destination ${recorded} for move ${token} ${why}; refusing to file a duplicate epic`,
      );
    return recorded;
  }
  for (const r of await tracker.listRelations(epic))
    if (r.type === "related" && (await filedFor(tracker, r.issue, snap, token)))
      return r.issue;
  const hits = await tracker.searchIssues(token, { includeClosed: true });
  for (const hit of hits.slice(0, MAX_SEARCH_HITS))
    if (await filedFor(tracker, hit.identifier, snap, token))
      return hit.identifier;
  return null;
}

/** Why an issue is no open follow-up epic, or `null` when it is an epic nobody holds that has not started. */
function whyNotOpenEpic(
  dest: Awaited<ReturnType<PlanTracker["poolIssue"]>>,
): string | null {
  if (dest === null) return "cannot be read";
  if (!dest.isEpic) return "is not an epic";
  if (isTerminal(dest.state)) return `is already ${dest.state.name}`;
  if (!isNotStarted(dest.state)) return `has started (${dest.state.name})`;
  return dest.assignee === null ? null : "is assigned to someone";
}

/** An existing destination must be an open epic nobody holds: unassigned and not started. */
export async function openFollowUp(
  tracker: PlanTracker,
  key: string,
  issue: string,
): Promise<void> {
  const why = whyNotOpenEpic(await tracker.poolIssue(key));
  if (why !== null)
    throw new MoveRefusedError(
      `${key} ${why}, so it is no open follow-up epic to move ${issue} to; nothing was written for its move`,
    );
}

/** The follow-up epic: the open one the row names, or the one a previous run filed, or a new one whose key is recorded at once. */
async function followUpEpic(
  tracker: PlanTracker,
  snap: Snapshot,
  o: MoveOp,
  recorded: string | null,
): Promise<string> {
  const epic = snap.epic.identifier;
  if ("epic" in o.to) {
    await openFollowUp(tracker, o.to.epic, o.issue);
    return o.to.epic;
  }
  if (!("newEpic" in o.to)) throw new MoveRefusedError(`${o.issue}: no epic`);
  const token = moveToken(epic, o.issue, o.to);
  const found = await findFollowUp(tracker, snap, token, recorded);
  if (found !== null) {
    // A destination an earlier run found may have closed, been assigned or started since.
    await openFollowUp(tracker, found, o.issue);
    return found;
  }
  const filed = await tracker.createIssue({
    title: o.to.newEpic.title,
    description: followUpDescription(epic, snap.epic.title, token),
    labels: [snap.settings.epicLabel],
    ...(o.to.newEpic.type === undefined ? {} : { type: o.to.newEpic.type }),
  });
  await tracker.postComment(
    epic,
    destinationBody(epic, token, filed.identifier),
  );
  return filed.identifier;
}

/** Link `a` to `b` as related unless a relation already says so. */
async function relateOnce(
  tracker: PlanTracker,
  a: string,
  b: string,
): Promise<void> {
  const held = await tracker.listRelations(a);
  if (!held.some((r) => r.type === "related" && r.issue === b))
    await tracker.relate(a, "related", b);
}

/**
 * Write one approved move. `landed` is called once the record is on the
 * epic: from then on a failure leaves the move partly written, which the row
 * reports, and a rerun completes it. A move refused after the record was
 * posted withdraws the record with a marked comment, so it does not claim a
 * move that will not happen.
 */
function resolveMarkers(
  markers: readonly TimedMoveMarker[],
  issue: string,
): {
  rec: Exclude<ReturnType<typeof recordState>, { kind: "ambiguous" }>;
  recorded: string | null;
} {
  const rec = recordState(markers);
  if (rec.kind === "ambiguous")
    throw new MoveRefusedError(`${issue}: ${rec.reason}`);
  const dest = destinationState(markers);
  if (dest.kind === "ambiguous")
    throw new MoveRefusedError(`${issue}: ${dest.reason}`);
  return {
    rec,
    recorded: dest.kind === "destination" ? dest.destination : null,
  };
}

export async function runMove(
  tracker: PlanTracker,
  snap: Snapshot,
  o: MoveOp,
  run: MoveRun,
  landed: () => void = () => undefined,
): Promise<void> {
  const epic = snap.epic.identifier;
  await assertNotStarted(tracker, o.issue, run);
  const token = moveToken(epic, o.issue, o.to);
  const seen = movesMarkers(
    (await tracker.issueComments(epic)).comments,
    token,
  );
  const before = resolveMarkers(seen, o.issue);
  let recorded = before.recorded;
  if (before.rec.kind !== "standing" || before.rec.digest !== run.digest) {
    await tracker.postComment(epic, recordBody(snap, o, run));
    // Mark written as soon as the record comment succeeds, so a failed re-read
    // below still records the row in the partial-write report.
    landed();
    // Read again after the record is posted, so a destination marker already
    // recorded on the epic is seen. The record must still stand for this
    // approval, and the destination is chosen from both reads, so one the
    // second read omits still counts.
    const fresh = movesMarkers(
      (await tracker.issueComments(epic)).comments,
      token,
    );
    const after = resolveMarkers(fresh, o.issue);
    if (after.rec.kind !== "standing" || after.rec.digest !== run.digest)
      throw new MoveRefusedError(
        `${o.issue}: the move record no longer stands for this approval after it was posted`,
      );
    recorded = resolveMarkers([...seen, ...fresh], o.issue).recorded;
  } else {
    landed();
  }
  try {
    const destination =
      "backlog" in o.to ? null : await followUpEpic(tracker, snap, o, recorded);
    if (destination !== null) await relateOnce(tracker, destination, epic);
    await relateOnce(tracker, o.issue, epic);
    // One more look before the write that moves the child.
    await assertNotStarted(tracker, o.issue, run);
    await tracker.updateIssue(o.issue, { parent: destination });
  } catch (error) {
    if (error instanceof MoveRefusedError)
      await tracker
        .postComment(epic, retractionBody(snap, o, error.message))
        .catch((err: unknown) =>
          swallow(
            err,
            "the retraction is best effort; the refusal is reported",
          ),
        );
    throw error;
  }
}
