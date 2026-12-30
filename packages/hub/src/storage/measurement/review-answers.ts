// Scope: what became of the comments of a review. The facts of a thread and the
// message of the host go, so two kinds of rows stay: one for each comment that a
// read showed, with who raised it as a kind and the version it was written on,
// and one for each attempt that answered some, written with its result. A row
// names a thread and a version only by digests that no one but this Hub can
// make, because the thread's own ID, and the commit beside the day, lead to the
// account that raised it.
import { sql } from "drizzle-orm/sql";
import { byCodeUnit } from "../../core/source-bindings/checkpoint.ts";
import { first, type Queries, type ReviewDigest } from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import { REVIEW_ANSWERS } from "../source-events.ts";
import type { ReadThread, SourceItemRef } from "../source-model.ts";
import { sourceItemOf, workIdOf } from "../work-id.ts";
import { ofRepository } from "./boundary.ts";
import { pullPurges } from "./erased.ts";
import { coveredBy, endedWithPull, repositoriesNow } from "./kept-names.ts";
import { type Fields, fields } from "./model.ts";
import { dayOf, keptAfter } from "./periods.ts";
import type { WorkResult } from "./report.ts";

type Proposal = Extract<WorkResult, { resultKind: "proposal" }>;
type Answer = NonNullable<Proposal["reviewAnswers"]>[number]["answer"];

/** What a read told of a comment. What nobody knows is left out. */
interface Raised {
  readonly raisedBy?: ReadThread["raisedBy"];
  /** Stands for the version of the pull request it was written on. The commit
   * itself leads, with the day, to the comment on GitHub's pages. */
  readonly seenOn?: string;
}

interface AttemptAnswers {
  readonly version: 1;
  /** Whether the round handed in a commit together with its answers. */
  readonly hasCommit: boolean;
  /** By digest: the order of the offer would tell which thread is which. */
  readonly answers: readonly (Raised & {
    readonly thread: string;
    readonly answer: Answer;
  })[];
  /** Something else came with them: a thread that its offer did not name, one a
   * second time, or any answers of an attempt that is no review round. */
  readonly dropped?: true;
  /** A later report said something else. */
  readonly disputed?: true;
  /** An earlier row could not be read. */
  readonly lost?: true;
}

const KINDS = ["person", "automatic"] as const;
const ANSWERS: readonly unknown[] = [
  "fixed",
  "answered",
  "deferred",
  "person",
  "rejected",
] satisfies Answer[];

/** What a stored row says of a comment, or undefined when it can't be read. */
function raisedIn(value: Fields | undefined): Raised | undefined {
  const { raisedBy, seenOn } = value ?? {};
  const kind = KINDS.find((one) => one === raisedBy);
  if (
    !value ||
    (raisedBy !== undefined && !kind) ||
    (seenOn !== undefined && typeof seenOn !== "string")
  )
    return undefined;
  return { ...(kind && { raisedBy: kind }), ...(seenOn && { seenOn }) };
}

/** What a comment's row says of its pull request. The comment is a part of it, so
 * no two rows say the same, and only the Hub's key tells that they belong
 * together. */
const pullOf = (
  digest: ReviewDigest,
  { partition, item }: SourceItemRef,
  thread: string,
) => digest("pull", partition, canonicalJson([item, thread]));

const isDigest = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** Whether the purge of a pull request ended the row of a comment. The row says
 * which one it is of only to the Hub, and one that nobody can compare may be of
 * the purged one. */
export function commentEndedWithPull(
  tx: Queries,
  partition: string,
  digest: ReviewDigest | undefined,
) {
  const purges = pullPurges(tx).flatMap(({ pullId, throughMs }) => {
    const ref = sourceItemOf(pullId);
    return ref?.partition === partition ? [{ ref, throughMs }] : [];
  });
  return (thread: string, row: Fields | undefined, dayMs: number): boolean =>
    purges.some(
      ({ ref, throughMs }) =>
        dayMs <= throughMs &&
        (!digest ||
          !isDigest(row?.pull) ||
          row?.pull === pullOf(digest, ref, thread)),
    );
}

/** The rows of these comments that a repository's partition holds. One that a
 * purge ended or that has had its time tells nothing, also before upkeep comes to
 * it. */
function seenComments(
  tx: Queries,
  partition: string,
  threads: readonly string[],
  digest: ReviewDigest,
  nowMs: number,
) {
  if (threads.length === 0)
    return new Map<string, { dayMs: number; row: Fields | undefined }>();
  const covered = coveredBy(tx);
  const ended = commentEndedWithPull(tx, partition, digest);
  const after = keptAfter(nowMs);
  const names = ofRepository(partition);
  return new Map(
    tx
      .all<{ entity: string; body: string; occurred_ms: bigint }>(
        sql`SELECT entity,body,occurred_ms FROM event_record WHERE p=${partition} AND family=${REVIEW_ANSWERS}
          AND revision=1 AND entity IN (SELECT value FROM json_each(${JSON.stringify(threads)}))`,
      )
      .map(({ entity, body, occurred_ms }) => {
        const held = fields(parseStoredJson(body));
        const row = held?.version === 1 ? held : undefined;
        return [entity, { dayMs: Number(occurred_ms), row }] as const;
      })
      .filter(
        ([thread, { dayMs, row }]) =>
          dayMs > after && !covered(names, dayMs) && !ended(thread, row, dayMs),
      ),
  );
}

/** Whether a comment can be the one that a row holds, as far as the row tells. A
 * comment never moves to another version. */
const canBe = (held: Raised, said: Raised) =>
  (!held.seenOn || held.seenOn === said.seenOn) &&
  (!held.raisedBy || !said.raisedBy || held.raisedBy === said.raisedBy);

/** Keep each comment that a read of a pull showed, answered or not, in the
 * decision that keeps the read. What was known first stands, because a thread
 * whose first comment was deleted shows the next one as its first, and one that
 * differs in what the row holds tells nothing of it. Its day is the one on which
 * it was raised: it stays the same after a restore, and no later read makes an
 * old comment new. One that was raised too long ago leaves nothing.
 * They are written in the order of the digests, since GitHub's order would tell
 * which comment is which. */
export function keepSeenComments(
  tx: Queries,
  {
    partition,
    binding,
    observedAtMs,
  }: { partition: string; binding: string; observedAtMs: number },
  threads: readonly ReadThread[],
  digest: ReviewDigest | undefined,
) {
  if (!digest || threads.length === 0) return;
  const names = ofRepository(partition);
  const covered = coveredBy(tx);
  const pullId = workIdOf({ partition, item: binding }) ?? "";
  const ended = endedWithPull(tx, []);
  const after = keptAfter(observedAtMs);
  const shown = threads
    .flatMap(({ threadId, raisedBy, comments: [opener] }) => {
      if (!opener) return [];
      const dayMs = dayOf(Math.min(opener.createdAtMs, observedAtMs));
      const said: Raised = {
        ...(raisedBy && { raisedBy }),
        ...(opener.headSha && {
          seenOn: digest("version", partition, opener.headSha),
        }),
      };
      return dayMs <= after || covered(names, dayMs) || ended(pullId, dayMs)
        ? []
        : [{ thread: digest("thread", partition, threadId), dayMs, said }];
    })
    .sort((a, b) => byCodeUnit(a.thread, b.thread));
  const known = seenComments(
    tx,
    partition,
    shown.map(({ thread }) => thread),
    digest,
    observedAtMs,
  );
  for (const { thread, dayMs, said } of shown) {
    const before = known.get(thread);
    const row = before?.row;
    const held = raisedIn(row);
    if (held && (before?.dayMs !== dayMs || !canBe(held, said))) continue;
    const body = canonicalJson({
      version: 1,
      ...said,
      ...held,
      pull: pullOf(digest, { partition, item: binding }, thread),
      ...((row?.lost === true || (before && !held)) && {
        lost: true,
      }),
    });
    if (row && canonicalJson(row) === body) continue;
    tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES (${partition},${REVIEW_ANSWERS},${thread},1,${canonicalJson(names)},${dayMs},${body})
      ON CONFLICT(p,family,entity,revision) DO UPDATE SET binding=excluded.binding,
        occurred_ms=excluded.occurred_ms,body=excluded.body`);
  }
}

/** The threads that a review round was offered. Undefined for other work, and
 * for an offer that can't be read. */
function offeredThreads(
  tx: Queries,
  { workId, attempt }: Proposal,
): ReadonlySet<unknown> | undefined {
  const offer = first<{ round: string | null }>(
    tx,
    sql`SELECT CASE WHEN json_valid(o.payload) THEN json_extract(o.payload,'$.round') END AS round
      FROM attempt_recovery AS r JOIN offer AS o ON o.p=r.p AND o.offer_id=r.offer_id
      WHERE r.p='work' AND r.work_id=${workId} AND r.attempt_no=${attempt}`,
  );
  const round = fields(parseStoredJson(offer?.round ?? undefined));
  return round?.task === "review.respond" && Array.isArray(round.points)
    ? new Set(round.points.map((point) => fields(point)?.id))
    : undefined;
}

/** The answers to threads of its own offer, each once. */
function ownAnswers(
  tx: Queries,
  result: Proposal,
  digest: ReviewDigest,
  nowMs: number,
) {
  const { reviewAnswers = [], workId } = result;
  const offered = offeredThreads(tx, result);
  const partition = sourceItemOf(workId)?.partition;
  const own = new Map<string, Answer>();
  for (const { threadId, answer } of reviewAnswers)
    if (offered?.has(threadId) && !own.has(threadId)) own.set(threadId, answer);
  const isWhole = offered !== undefined && own.size === reviewAnswers.length;
  if (!partition || own.size === 0) return { answers: [], isWhole };
  const given = [...own].map(([threadId, answer]) => ({
    thread: digest("thread", partition, threadId),
    answer,
  }));
  const known = seenComments(
    tx,
    partition,
    given.map(({ thread }) => thread),
    digest,
    nowMs,
  );
  const answers = given
    .map((one) => ({ ...one, ...raisedIn(known.get(one.thread)?.row) }))
    .sort((a, b) => byCodeUnit(a.thread, b.thread));
  return { answers, isWhole };
}

const isAnswer = (value: unknown) => {
  const one = fields(value);
  return (
    typeof one?.thread === "string" &&
    ANSWERS.includes(one.answer) &&
    raisedIn(one) !== undefined
  );
};

/** The kept answers of an attempt, or undefined when a part can't be read. */
function answersIn(body: string): AttemptAnswers | undefined {
  const row = fields(parseStoredJson(body));
  return row?.version === 1 &&
    typeof row.hasCommit === "boolean" &&
    Array.isArray(row.answers) &&
    row.answers.every(isAnswer)
    ? (row as unknown as AttemptAnswers)
    : undefined;
}

/** What the host said, without what the Hub knew of the comments by then. */
const saidIn = ({ hasCommit, answers, dropped }: AttemptAnswers) =>
  canonicalJson([
    hasCommit,
    answers.map(({ thread, answer }) => [thread, answer]),
    dropped === true,
  ]);

/** The binding is part of an index, and PostgreSQL refuses a long entry of one.
 * A row that names no repository goes with any purge. */
const MAX_BINDING = 1_000;

/** Keep how an attempt answered its review comments, in the decision that
 * stores its result. A result that says nothing of them leaves no row, which
 * means not known. Nothing in them refuses the result, and the first statement
 * stands. A round that ended too long ago leaves none. */
export function keepReviewAnswers(
  tx: Queries,
  result: WorkResult,
  receivedAtMs: number,
  digest: ReviewDigest | undefined,
) {
  if (!digest || !("reviewAnswers" in result) || !result.reviewAnswers) return;
  const { workId, attempt, completedAtMs, patchDigest } = result;
  const atMs = Math.min(completedAtMs, receivedAtMs);
  const names = [...new Set(repositoriesNow(tx, [workId])(workId))].sort(
    byCodeUnit,
  );
  const after = keptAfter(receivedAtMs);
  if (
    atMs <= after ||
    coveredBy(tx)(names, atMs) ||
    endedWithPull(tx, [workId])(workId, atMs, attempt)
  )
    return;
  const { answers, isWhole } = ownAnswers(tx, result, digest, receivedAtMs);
  const said: AttemptAnswers = {
    version: 1,
    hasCommit: patchDigest !== undefined,
    answers,
    ...(isWhole ? {} : { dropped: true }),
  };
  const row = first<{ body: string }>(
    tx,
    sql`SELECT body FROM event_record WHERE p='work' AND family=${REVIEW_ANSWERS}
      AND entity=${workId} AND revision=${attempt} AND occurred_ms>${after}`,
  );
  const held = row && answersIn(row.body);
  if (held && (held.disputed || saidIn(held) === saidIn(said))) return;
  const body = canonicalJson(
    held
      ? { ...held, disputed: true }
      : { ...said, ...(row && { lost: true }) },
  );
  const listed = canonicalJson(names);
  const binding = Buffer.byteLength(listed) <= MAX_BINDING ? listed : "[]";
  if (held)
    tx.run(sql`UPDATE event_record SET body=${body} WHERE p='work'
      AND family=${REVIEW_ANSWERS} AND entity=${workId} AND revision=${attempt}`);
  else
    tx.run(sql`INSERT INTO event_record(p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work',${REVIEW_ANSWERS},${workId},${attempt},${binding},${atMs},${body})
      ON CONFLICT(p,family,entity,revision) DO UPDATE SET binding=excluded.binding,
        occurred_ms=excluded.occurred_ms,body=excluded.body`);
}
