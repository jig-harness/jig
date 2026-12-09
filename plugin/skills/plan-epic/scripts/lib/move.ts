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
import { DriftError } from "./drift.ts";
import {
  isTerminal,
  type MoveTarget,
  type Plan,
  type Row,
  type Snapshot,
} from "./model.ts";
import { followUpTypeOf } from "./plan-moves.ts";
import { isNotStarted } from "./scope.ts";
import type { PlanEpicScope } from "./settings.ts";
import type { StartEvidence } from "./start-evidence.ts";
import type { PlanTracker } from "./tracker-read.ts";

type MoveOp = Extract<Row["op"], { op: "move" }>;

/** A move apply refuses before it writes anything for it: the child may have started, or the destination is unusable. */
export class MoveRefusedError extends DriftError {}

/** What names a destination in a row key and in the move's token. */
export function moveDescriptor(to: MoveTarget): string {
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

async function assertNotStarted(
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

/** The record the original epic keeps of a move: a marker a rerun reads, and a sentence a person reads. */
function recordBody(snap: Snapshot, o: MoveOp, run: MoveRun): string {
  const token = moveToken(snap.epic.identifier, o.issue, o.to);
  // `<` and `>` are escaped so a title can never close the comment early.
  const data = JSON.stringify({
    issue: o.issue,
    digest: run.digest,
    to: o.to,
    token,
  })
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  return [
    `<!-- plan-epic:move ${data} -->`,
    `**/jig:plan-epic moved ${o.issue} out of this epic** (${token})`,
    "",
    `- Why: ${o.reason} (${o.sign})`,
    `- Where it goes: ${describeTarget(o.to)}`,
    `- A person approved it with digest \`${run.digest}\`. ${o.issue} stays \`related\` to this epic, and the epic's acceptance review judges the scope that remains.`,
  ].join("\n");
}

const MAX_SEARCH_HITS = 20;

/** The follow-up epic an earlier run filed for this move: linked to the epic, or found by its token. */
async function findFollowUp(
  tracker: PlanTracker,
  epic: string,
  token: string,
): Promise<string | null> {
  const carries = async (key: string) =>
    ((await tracker.getIssue(key))?.description ?? "").includes(token);
  for (const r of await tracker.listRelations(epic))
    if (r.type === "related" && (await carries(r.issue))) return r.issue;
  const hits = await tracker.searchIssues(token, { includeClosed: true });
  for (const hit of hits.slice(0, MAX_SEARCH_HITS))
    if (await carries(hit.identifier)) return hit.identifier;
  return null;
}

/** The follow-up epic: the open one the row names, or the one a previous run filed, or a new one. */
async function followUpEpic(
  tracker: PlanTracker,
  snap: Snapshot,
  o: MoveOp,
): Promise<string> {
  const epic = snap.epic.identifier;
  if ("epic" in o.to) {
    const dest = await tracker.poolIssue(o.to.epic);
    if (dest === null || isTerminal(dest.state))
      throw new MoveRefusedError(
        `${o.to.epic} is not an open epic to move ${o.issue} to; nothing was written for its move`,
      );
    return o.to.epic;
  }
  if (!("newEpic" in o.to)) throw new MoveRefusedError(`${o.issue}: no epic`);
  const token = moveToken(epic, o.issue, o.to);
  const found = await findFollowUp(tracker, epic, token);
  if (found !== null) return found;
  const filed = await tracker.createIssue({
    title: o.to.newEpic.title,
    description: [
      `A follow-up epic for work moved out of ${epic} (${snap.epic.title}), whose designed scope does not need it.`,
      "",
      `The record of the move is on ${epic}. Move reference: ${token}`,
    ].join("\n"),
    labels: [snap.settings.epicLabel],
    ...(o.to.newEpic.type === undefined ? {} : { type: o.to.newEpic.type }),
  });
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
 * reports, and a rerun completes it.
 */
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
  const recorded = (await tracker.listComments(epic)).some((c) =>
    c.body.includes(token),
  );
  if (!recorded) await tracker.postComment(epic, recordBody(snap, o, run));
  landed();
  const destination =
    "backlog" in o.to ? null : await followUpEpic(tracker, snap, o);
  if (destination !== null) await relateOnce(tracker, destination, epic);
  await relateOnce(tracker, o.issue, epic);
  await assertNotStarted(tracker, o.issue, run);
  await tracker.updateIssue(o.issue, { parent: destination });
}
