/**
 * The answers to a need's station decision the tick acted on, in the state
 * database's `station_answers` table, one row per answer and framing: the
 * repository, the target, the decision's key and digest, and the answer
 * itself (its comment and the time the reader counted it from). The row is
 * claimed before the step runs (`claimAnswer`), so a step runs once for an
 * answer whatever happens after; its outcome is written when the step ends.
 * A person who answers again writes a new comment, or edits theirs, which
 * makes a new row.
 *
 * A step that starts a session (a follow-up run again, a pickup released)
 * keeps the answer that session is handed (`carry`); the next launch of
 * that target takes it, once (`takeCarried`), and its prompt quotes it.
 * A whole-batch question whose anchor stays carried by its pull request
 * keeps a continuation instead: the next pickup of a member it released
 * takes it, never a launch of the anchor, and the answer's row says which
 * launch was handed it.
 */
import { stateRoot } from "../receipts.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { swallow } from "../../shared/errors.ts";
import { inTransaction, stateDb } from "./state.ts";
import { STATION_OPTIONS } from "../../shared/decisions/station.ts";
import { currentIso } from "../../shared/time.ts";

/** What a session started on a person's answer is handed: the decision's question, the option chosen and what it states, and the person's note. */
export interface CarriedAnswer {
  question: string;
  option: string;
  recommended: boolean;
  changes: string;
  costs: string;
  note?: string;
  by: string;
  url: string;
  /** The step that carried it; absent from carries an earlier version kept. */
  step?: string;
  /** A continuation's members: the ones its answer released, which the session it is handed acts on alone. */
  scope?: string[];
  /** A continuation's anchor, whose claim stays with what carries it. */
  anchor?: string;
  /** What carries a continuation's anchor: its open pull request, or its `pr_open` state. */
  carriedBy?: string;
}

/** The step of an answer whose whole-batch question's anchor stays carried: the next pickup of a member it released is handed it. */
export const CONTINUATION_STEP = "continuation";

/** One answer the tick acted on, as its row reads. */
export interface ActedAnswer {
  option: string;
  author: string;
  /** The system that named `author`, when the dashboard's own send vouched for it. */
  authenticatedBy?: "forge" | "tracker" | "tailnet";
  answer: string;
  /** `null` while the step that claimed it has not written how it ended. */
  outcome: "done" | "refused" | "held" | null;
  detail: string | null;
}

/** An answer's identity: the decision it answers and the comment that gives it. */
export interface AnswerRow {
  repo: string;
  target: string;
  key: string;
  digest: string;
  /** The answer's comment link and the time it was counted from. */
  answer: string;
  author: string;
  /** The system that named `author`, when the dashboard's own send vouched for it. */
  authenticatedBy?: "forge" | "tracker" | "tailnet";
  option: string;
}

/**
 * Claim `row` for its step: `true` when this call claimed it, `false` when a
 * tick already had. The answer a session the step starts is handed (`carry`)
 * is kept with the claim, before the step's effect, so a tick that dies
 * between the effect and its outcome still leaves the next launch the answer;
 * a step that ends refused takes it back (`finishAnswer`), and a newer answer
 * to the same decision retires the carries of the earlier ones.
 */
export function claimAnswer(
  row: AnswerRow,
  carry: CarriedAnswer | null = null,
  root = stateRoot(),
): boolean {
  const db = stateDb(root);
  return inTransaction(db, () => {
    const done = db
      .query(
        `INSERT OR IGNORE INTO station_answers
       (repo, target, key, digest, answer, author, authenticated_by, option, claimed_at, carry)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.repo,
        row.target,
        row.key,
        row.digest,
        row.answer,
        row.author,
        row.authenticatedBy ?? null,
        row.option,
        currentIso(),
        carry === null ? null : JSON.stringify(carry),
      );
    if (done.changes !== 1) return false;
    // A newer answer to the same decision supersedes the earlier ones'
    // carries, interrupted rows included and whatever framing they answered:
    // an older option must not become a later session's instructions.
    db.query(
      `UPDATE station_answers SET carry = NULL
       WHERE repo = ? AND target = ? AND key = ?
         AND NOT (digest = ? AND answer = ?)
         AND carry IS NOT NULL AND consumed_by IS NULL`,
    ).run(row.repo, row.target, row.key, row.digest, row.answer);
    return true;
  });
}

/** Write how the step on `row` ended, with the answer a session it starts is handed. */
export function finishAnswer(
  row: AnswerRow,
  outcome: "done" | "refused" | "held",
  detail: string,
  carry: CarriedAnswer | null,
  root = stateRoot(),
): void {
  stateDb(root)
    .query(
      `UPDATE station_answers SET outcome = ?, detail = ?, carry = ?
       WHERE repo = ? AND target = ? AND key = ? AND digest = ? AND answer = ?`,
    )
    .run(
      outcome,
      detail,
      carry === null ? null : JSON.stringify(carry),
      row.repo,
      row.target,
      row.key,
      row.digest,
      row.answer,
    );
}

/** Give back the claim on `row` of a step that has not taken effect, so the next tick runs it again. */
export function unclaimAnswer(row: AnswerRow, root = stateRoot()): void {
  stateDb(root)
    .query(
      `DELETE FROM station_answers
       WHERE repo = ? AND target = ? AND key = ? AND digest = ? AND answer = ?
         AND outcome IS NULL`,
    )
    .run(row.repo, row.target, row.key, row.digest, row.answer);
}

/** The row of an answer the tick already claimed; `null` when it has none. */
export function actedAnswer(
  row: Omit<AnswerRow, "author" | "option">,
  root = stateRoot(),
): ActedAnswer | null {
  const found = stateDb(root)
    .query(
      `SELECT option, author, authenticated_by AS authenticatedBy, answer, outcome, detail FROM station_answers
       WHERE repo = ? AND target = ? AND key = ? AND digest = ? AND answer = ?`,
    )
    .get(row.repo, row.target, row.key, row.digest, row.answer) as {
    option: string;
    author: string;
    authenticatedBy: string | null;
    answer: string;
    outcome: string | null;
    detail: string | null;
  } | null;
  if (found === null) return null;
  const outcome =
    found.outcome === "done" ||
    found.outcome === "refused" ||
    found.outcome === "held"
      ? found.outcome
      : null;
  const authenticatedBy =
    found.authenticatedBy === "tailnet" ? ("tailnet" as const) : undefined;
  return {
    option: found.option,
    author: found.author,
    ...(authenticatedBy === undefined ? {} : { authenticatedBy }),
    answer: found.answer,
    outcome,
    detail: found.detail,
  };
}

/** When the tick claimed the answer of `row`; `null` when it has not. */
export function claimedAt(
  row: Omit<AnswerRow, "author" | "option">,
  root = stateRoot(),
): string | null {
  const found = stateDb(root)
    .query(
      `SELECT claimed_at FROM station_answers
       WHERE repo = ? AND target = ? AND key = ? AND digest = ? AND answer = ?`,
    )
    .get(row.repo, row.target, row.key, row.digest, row.answer) as {
    claimed_at: string;
  } | null;
  return found?.claimed_at ?? null;
}

function carriedOf(json: string | null): CarriedAnswer | null {
  if (json === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (err) {
    swallow(
      err,
      "a carried answer kept with a station answer does not read as JSON",
    );
    return null;
  }
  return isCarriedAnswer(value) ? value : null;
}

/** Whether a value is a carried answer, as a launch record reads it back. */
export function isCarriedAnswer(value: unknown): value is CarriedAnswer {
  return (
    isMapping(value) &&
    ["question", "option", "changes", "costs", "by", "url"].every(
      (k) => typeof value[k] === "string",
    ) &&
    typeof value.recommended === "boolean" &&
    ["note", "step", "anchor", "carriedBy"].every(
      (k) => value[k] === undefined || typeof value[k] === "string",
    ) &&
    (value.scope === undefined ||
      (Array.isArray(value.scope) &&
        value.scope.every((k) => typeof k === "string")))
  );
}

/**
 * Whether a carried answer is a release the tick carries out whole, so no
 * session is handed it. A carry that names its step is judged by it; one
 * with no recorded step (persisted before the step was kept) is judged by
 * its option's name, which a session-framed option of the same name from
 * that time cannot be told from.
 */
export function isCarriedReleaseDone(c: CarriedAnswer): boolean {
  return c.step === undefined
    ? c.option === STATION_OPTIONS.release.name
    : c.step === "release";
}

/** Whether a carry is no task for a launch of its own target: a release the tick carried out whole, or a continuation, which a member's pickup takes. */
function ownTask(c: CarriedAnswer | null): boolean {
  return (
    c === null || (!isCarriedReleaseDone(c) && c.step !== CONTINUATION_STEP)
  );
}

/** Whether a carry is a continuation whose scope holds every one of `keys`, none of them its anchor: a launch the anchor is part of, or one that also carries an item outside the scope, never takes one, since its session would be handed scope and claim instructions that disagree. */
function continuesFor(
  c: CarriedAnswer | null,
  keys: readonly string[],
): boolean {
  return (
    c?.step === CONTINUATION_STEP &&
    (c.anchor === undefined || !keys.includes(c.anchor)) &&
    keys.every((key) => (c.scope ?? []).includes(key))
  );
}

/** What narrows the read to a target's own carries and the continuations, which `continuesFor` then checks exactly. */
const CONTINUATION_LIKE = `%"step":"${CONTINUATION_STEP}"%`;

/**
 * The items a pickup must launch alone, outside any batch, or its session
 * could not be handed the answer meant for it: each item named by an
 * untaken continuation's scope, and each item with an untaken answer of its
 * own, which only a launch of that item takes (`takeCarried`).
 */
export function keptApartKeys(repo: string, root = stateRoot()): Set<string> {
  const keys = continuationScopeKeys(repo, root);
  const rows = stateDb(root)
    .query(
      `SELECT target, carry FROM station_answers
       WHERE repo = ? AND carry IS NOT NULL AND consumed_by IS NULL`,
    )
    .all(repo) as { target: string; carry: string }[];
  for (const row of rows) {
    const carry = carriedOf(row.carry);
    if (carry !== null && ownTask(carry)) keys.add(row.target);
  }
  return keys;
}

/** The items named by an untaken continuation's scope: a pickup of one of them must launch apart from items outside the scope, or its session could not be handed the answer. */
function continuationScopeKeys(repo: string, root = stateRoot()): Set<string> {
  const rows = stateDb(root)
    .query(
      `SELECT carry FROM station_answers
       WHERE repo = ? AND carry IS NOT NULL AND consumed_by IS NULL AND carry LIKE ?`,
    )
    .all(repo, CONTINUATION_LIKE) as { carry: string }[];
  return new Set(
    rows.flatMap((r) => {
      const c = carriedOf(r.carry);
      return c?.step === CONTINUATION_STEP ? (c.scope ?? []) : [];
    }),
  );
}

/** The line a continuation's answer gains when launch record `record` takes it. */
const receiptOf = (record: string) => `; handed to pickup ${record}`;

/**
 * The answer the next session of `target` is handed, taken for the launch
 * record `record`: the newest carried answer of `target` no launch has
 * taken, else, for a pickup, the newest untaken continuation whose scope
 * names `target` and every one of the batch's `members`, whose row then says which
 * launch took it. `null` when there is none.
 */
export function takeCarried(
  repo: string,
  target: string,
  record: string,
  root = stateRoot(),
  members: readonly string[] = [],
): CarriedAnswer | null {
  const db = stateDb(root);
  return inTransaction(db, () => {
    const rows = db
      .query(
        `SELECT rowid, target, carry FROM station_answers
         WHERE repo = ? AND carry IS NOT NULL AND consumed_by IS NULL
           AND (target = ? OR carry LIKE ?)
         ORDER BY claimed_at DESC, rowid DESC`,
      )
      .all(repo, target, CONTINUATION_LIKE) as {
      rowid: number;
      target: string;
      carry: string;
    }[];
    const keys = [target, ...members];
    // A release the tick carried out whole is no task for the next session:
    // carries an earlier version persisted for it are passed over.
    const own = rows.find(
      (r) => r.target === target && ownTask(carriedOf(r.carry)),
    );
    const found =
      own ?? rows.find((r) => continuesFor(carriedOf(r.carry), keys));
    if (found === undefined) return null;
    db.query("UPDATE station_answers SET consumed_by = ? WHERE rowid = ?").run(
      record,
      found.rowid,
    );
    // Only a continuation's row gains a receipt; a target's own keeps its detail as it was.
    if (own === undefined)
      db.query(
        "UPDATE station_answers SET detail = coalesce(detail, '') || ? WHERE rowid = ?",
      ).run(`${receiptOf(record)} of ${target}`, found.rowid);
    return carriedOf(found.carry);
  });
}

/** Give back the answer taken for launch record `record`, whose launch was discarded, so the next launch of its target is handed it; a continuation's receipt for that launch is withdrawn. */
export function returnCarried(record: string, root = stateRoot()): void {
  const receipt = receiptOf(record);
  stateDb(root)
    .query(
      `UPDATE station_answers SET consumed_by = NULL,
         detail = CASE WHEN instr(detail, ?1) > 0
           THEN substr(detail, 1, instr(detail, ?1) - 1) ELSE detail END
       WHERE consumed_by = ?2`,
    )
    .run(receipt, record);
}

/** The answer a person gave the decision this target's earlier session stopped on (or, for a pickup, a continuation naming it or one of its batch's `members`), taken for launch record `id`, as the record carries it; nothing when there is none. */
export function carried(
  repo: string,
  target: string,
  id: string,
  root = stateRoot(),
  members: readonly string[] = [],
): { answered?: CarriedAnswer } {
  const answered = takeCarried(repo, target, id, root, members);
  return answered === null ? {} : { answered };
}
