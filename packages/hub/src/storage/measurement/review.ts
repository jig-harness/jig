// Scope: the measurements of a review: the findings and threads on one page of
// a pull, and what a worker proposed for each. A page's text is never stored,
// only a digest that shows whether it changed.
import type {
  ReviewProposedReply,
  WorldReadReply,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../../recovery-log/integrity.ts";
import type { Queries, ReviewDigest } from "../connection.ts";
import { canonicalJson, repoPartition } from "../records.ts";
import { pullItem } from "../source-facts.ts";
import type { ReadThread, TrustedReadCommit } from "../source-model.ts";
import { boundaryReader } from "./boundary.ts";
import { eventsOf, type Fact, keepFact, newestOf } from "./facts.ts";
import { contentDigest, type Fields, readEvidence } from "./model.ts";
import { type Change, evidenceChanged } from "./publish.ts";
import { keepSeenComments } from "./review-answers.ts";

/** What the Hub's configuration says for the comments that stay. */
export interface ReviewConfig {
  readonly reviewDigest?: ReviewDigest;
}

type PageFacts = Pick<
  WorldReadReply["payload"],
  "headSha" | "reviewPage" | "summaryFindings" | "threads"
>;

/** One page of a pull's review, as a governed read returned it. */
export interface ReviewPage extends PageFacts {
  readonly sourceInstanceId: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly observedAtMs: number;
}

/** Only a first page that holds every occurrence shows the whole review. */
function pageCoverage(page: PageFacts): string {
  const { reviewPage, summaryFindings = [], threads = [] } = page;
  if (!reviewPage) return "unknown";
  return reviewPage.offset === 0 &&
    reviewPage.total === summaryFindings.length + threads.length
    ? "complete"
    : "partial";
}

const textDigest = (text: string) =>
  digestBytes(new TextEncoder().encode(text));

type Thread = NonNullable<PageFacts["threads"]>[number];

/** A thread belongs to the time of its first comment. */
function threadFacts({ comments = [], ...thread }: Thread) {
  const times = comments.map(({ createdAtMs }) => createdAtMs);
  const details: Fields = {
    threadId: thread.threadId,
    resolved: thread.resolved,
    path: thread.path ?? null,
    line: thread.line ?? null,
    comments: comments.map(({ author, createdAtMs, body }) => ({
      author,
      createdAtMs,
      bodyDigest: textDigest(body),
    })),
  };
  return {
    occurredAtMs: times.length > 0 ? Math.min(...times) : null,
    externalActorId: comments[0]?.author ?? null,
    details,
  };
}

/** Store the findings and threads of one page. */
export function foldReviewPage(tx: Queries, page: ReviewPage) {
  const target = pullItem(page.prNumber);
  const shared = {
    partition: repoPartition(page.sourceInstanceId, page.repositoryId),
    binding: target,
    observedAtMs: page.observedAtMs,
    coverage: pageCoverage(page),
  };
  if (page.reviewPage) {
    const pageEventId = canonicalJson([
      target,
      page.headSha ?? null,
      page.observedAtMs,
    ]);
    const pageDetails = canonicalJson({
      version: 1,
      page: {
        headSha: page.headSha ?? null,
        offset: page.reviewPage.offset,
        total: page.reviewPage.total,
        threadIds: (page.threads ?? []).map((t) => t.threadId),
      },
    });
    tx.run(
      sql`INSERT OR IGNORE INTO observation
        (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
        VALUES (${shared.partition},'forge-review-page',${pageEventId},1,${target},NULL,${shared.observedAtMs},${shared.coverage},${pageDetails})`,
    );
  }
  for (const finding of page.summaryFindings ?? []) {
    const { sourceKind, sourceId, sourceRevision, findingId } = finding;
    keepFact(tx, {
      ...shared,
      source: "forge-finding",
      eventId: canonicalJson([target, sourceKind, sourceId, findingId]),
      revision: sourceRevision,
      occurredAtMs: null,
      externalActorId: finding.authorId,
      details: {
        version: 1,
        finding: {
          sourceKind,
          sourceId,
          findingId,
          bodyDigest: textDigest(finding.body),
        },
      },
    });
  }
  for (const thread of page.threads ?? []) {
    const { details, ...facts } = threadFacts(thread);
    keepFact(tx, {
      ...shared,
      ...facts,
      source: "forge-thread",
      eventId: canonicalJson([target, thread.threadId]),
      revision: thread.threadRevision,
      details: { version: 1, thread: details },
    });
  }
}

/** Keep a thread when it says something new. The forge has no revision of a
 * thread, and resolving one or deleting a comment leaves every time in it as it
 * was, so the read that first shows a change dates it. */
function keepReadThread(
  tx: Queries,
  fact: Omit<Fact, "revision">,
  changed: (changes: readonly Change[]) => void,
) {
  const known = newestOf(tx, boundaryReader(tx), fact);
  const digest = contentDigest({
    ...fact,
    externalActorId: fact.externalActorId ?? null,
  });
  if (known?.digest === digest) return "repeat";
  const revision = Math.max(fact.observedAtMs, (known?.revision ?? 0) + 1);
  return keepFact(tx, { ...fact, revision }, { changed });
}

function readThreadFact(
  { threadId, resolved, comments }: ReadThread,
  shared: Pick<Fact, "partition" | "binding" | "observedAtMs" | "coverage">,
): Omit<Fact, "revision"> {
  const opener = comments[0]?.author;
  return {
    ...shared,
    source: "forge-thread",
    eventId: canonicalJson([shared.binding, threadId]),
    occurredAtMs: comments[0]?.createdAtMs ?? null,
    externalActorId: opener ?? null,
    details: {
      version: 1,
      thread: {
        threadId,
        resolved,
        // No count rests on an answer, so one adds nothing to what is known.
        comments: comments
          .filter(({ author }) => author === opener)
          .map((comment) => ({ ...comment })),
      },
    },
  };
}

/** Store the review that a trusted read of a pull showed, in the decision that
 * keeps the read itself. An unchanged review adds nothing. One that was not
 * read whole leaves a page that says so, and none of its threads. Only who
 * raised the comments that it does show is kept. */
export function foldReviewRead(
  tx: Queries,
  {
    captured,
    reads,
    reviewThreads,
    reviewThreadsShown = [],
  }: TrustedReadCommit,
  { reviewDigest }: ReviewConfig,
) {
  const read = reads[0];
  if (reviewThreads === undefined || read?.kind !== "forge") return;
  const { partition, target: binding } = captured;
  const { observedAtMs, headSha } = read.observation;
  const shared = { partition, binding, observedAtMs };
  const threads = (reviewThreads ?? []).map((thread) =>
    readThreadFact(thread, { ...shared, coverage: "complete" }),
  );
  const changes: Change[] = [];
  const kept = threads.map((thread) =>
    keepReadThread(tx, thread, (some) => changes.push(...some)),
  );
  evidenceChanged(tx, partition, ["thread"], changes, observedAtMs);
  keepSeenComments(
    tx,
    shared,
    reviewThreads ?? reviewThreadsShown,
    reviewDigest,
  );
  // A thread from before a purge stays out, and its later comments with it.
  const isWhole =
    reviewThreads !== null &&
    !kept.includes("purged") &&
    !kept.includes("disputed");
  const coverage = isWhole ? "complete" : "partial";
  const details = {
    version: 1,
    page: {
      headSha,
      offset: 0,
      total: reviewThreads?.length ?? null,
      threadIds: (reviewThreads ?? []).map(({ threadId }) => threadId),
      // A resolution or deletion can change the review without changing the thread IDs.
      threadDigest: textDigest(
        canonicalJson(threads.map(({ details }) => details)),
      ),
    },
  };
  const source = "forge-review-page";
  const [last] = readEvidence(
    tx,
    sql`${eventsOf(partition, source, binding)} AND o.binding=${binding}
      ORDER BY o.observed_ms DESC,o.revision DESC LIMIT 1`,
  );
  if (
    last?.coverage === coverage &&
    canonicalJson(last.details) === canonicalJson(details)
  )
    return;
  const eventId = canonicalJson([binding, headSha, observedAtMs]);
  const revision = last?.eventId === eventId ? last.revision + 1 : 1;
  tx.run(sql`INSERT INTO observation
    (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,details)
    VALUES (${partition},${source},${eventId},${revision},${binding},NULL,
      ${observedAtMs},${coverage},${canonicalJson(details)})`);
}

type Outcomes = Pick<
  ReviewProposedReply["payload"],
  "threadOutcomes" | "summaryOutcomes"
>;

/** What a worker proposed for the threads and findings it was given. */
export interface ReviewResponse extends Outcomes {
  readonly hostId: string;
  readonly leaseId: string;
  readonly workId: string;
  readonly attempt: number;
  readonly evidenceRevision: number;
  readonly receivedAtMs: number;
}

/** Store each proposed outcome. A proposal is not a disposition: it says what
 * the worker wants and not what the forge did. */
export function foldReviewResponse(
  tx: Queries,
  response: ReviewResponse,
  { target, generation }: { target: string; generation: number },
) {
  const { hostId, workId, attempt, evidenceRevision, receivedAtMs } = response;
  const outcomes: [subject: string[], outcome: Fields][] = [
    ...response.threadOutcomes.map(
      ({ threadId, ...outcome }): [string[], Fields] => [
        ["thread", threadId],
        outcome,
      ],
    ),
    ...(response.summaryOutcomes ?? []).map(
      ({ sourceKind, sourceId, findingId, ...outcome }): [string[], Fields] => [
        ["finding", sourceKind, sourceId, findingId],
        outcome,
      ],
    ),
  ];
  for (const [subject, outcome] of outcomes)
    keepFact(tx, {
      partition: "work",
      source: canonicalJson(["host", hostId]),
      eventId: canonicalJson(["response", workId, attempt, ...subject]),
      revision: evidenceRevision,
      binding: target,
      occurredAtMs: null,
      observedAtMs: receivedAtMs,
      coverage: "complete",
      workId,
      attempt,
      generation,
      hostId,
      details: { version: 1, subject, response: { ...outcome } },
    });
}
