// Treat review bodies as data. Persist only whether the configured GitHub
// reviewer vouched for this head and when it last reported.
import type { MergePolicy } from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import { members, wholeList } from "./graphql.ts";
import { commitSha, instantMs, type Json } from "./values.ts";

export type ReviewWitness = NonNullable<MergePolicy["reviewWitness"]>;

const loginOf = (value: string) => value.toLowerCase().replace(/\[bot\]$/, "");

export function isReviewer(author: unknown, witness: ReviewWitness): boolean {
  const actor = object(author);
  if (typeof actor?.login !== "string") return false;
  return witness.requireBot
    ? actor.__typename === "Bot" &&
        witness.logins.includes(loginOf(actor.login))
    : witness.logins.includes(actor.login.toLowerCase());
}

/** The lines of a comment that stand in no fenced code block. */
export function* unfencedLines(body: string) {
  let fence: string | undefined;
  for (const line of body.split("\n")) {
    const boundary = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (boundary) {
      if (!fence) fence = boundary;
      else if (boundary.startsWith(fence) && line.trim() === boundary)
        fence = undefined;
      continue;
    }
    if (!fence) yield line;
  }
}

function summarySha(body: string, marker: string): string | undefined {
  let sha: string | undefined;
  for (const line of unfencedLines(body)) {
    const candidate = /^ {0,3}<!--\s*(.*?)\s*-->\s*$/.exec(line)?.[1];
    const prefix = `${marker}:`;
    if (candidate?.startsWith(prefix))
      sha = commitSha(candidate.slice(prefix.length).trim());
  }
  return sha;
}

function stickySummary(comment: Json, witness: ReviewWitness) {
  if (
    !isReviewer(comment.author, witness) ||
    typeof comment.body !== "string" ||
    !comment.body.trimStart().startsWith(witness.stickyMarker)
  )
    return [];
  return [
    {
      comment,
      sha: summarySha(comment.body, witness.shaMarker),
      updated: instantMs(comment.updatedAt),
    },
  ];
}

/** The reviewer's newest summary, or each of those that share its time. */
function newestSummaries(pull: Json, witness: ReviewWitness) {
  const comments = wholeList(
    members(pull.witnessComments, (comment) => comment, 100),
  );
  if (!comments) return [];
  const summaries = comments.flatMap((comment) =>
    stickySummary(comment, witness),
  );
  if (summaries.some(({ updated }) => updated === undefined)) return [];
  const latest = Math.max(...summaries.map(({ updated }) => updated ?? 0));
  return summaries.filter(({ updated }) => updated === latest);
}

export const currentSummaries = (pull: Json, witness: ReviewWitness) =>
  newestSummaries(pull, witness).map(({ comment }) => comment);

function stickyReviewed(pull: Json, witness: ReviewWitness): boolean {
  const current = newestSummaries(pull, witness);
  return (
    current.length > 0 && current.every(({ sha }) => sha === pull.headRefOid)
  );
}

const isOfHead = (review: Json, pull: Json): boolean =>
  review.state !== "DISMISSED" &&
  commitSha(object(review.commit)?.oid) === pull.headRefOid;

/** Every review of this head that the reviewer submitted and nobody
 * dismissed. A later one, such as a reply, does not take an earlier one back. */
export const reviewsAtHead = (
  pull: Json,
  timeline: readonly unknown[],
  witness: ReviewWitness,
): readonly Json[] =>
  timeline
    .map((entry) => object(entry) ?? {})
    .filter(
      (entry) =>
        entry.__typename === "PullRequestReview" &&
        isReviewer(entry.author, witness) &&
        entry.state !== "PENDING" &&
        isOfHead(entry, pull),
    );

function reviewObjectReviewed(pull: Json, witness: ReviewWitness): boolean {
  const events = wholeList(members(pull.timelineItems, (entry) => entry, 100));
  const review = events?.findLast(
    (entry) =>
      entry.__typename === "PullRequestReview" &&
      isReviewer(entry.author, witness) &&
      entry.state !== "PENDING",
  );
  return !!review && isOfHead(review, pull);
}

export function reviewedHead(
  pull: Json,
  witness: ReviewWitness | null,
): boolean {
  if (!witness) return true;
  return witness.mode === "sticky"
    ? stickyReviewed(pull, witness)
    : reviewObjectReviewed(pull, witness);
}

/** Actual forge timestamps only. An old review read again is still old. */
function reviewerReportedAt(
  pull: Json,
  timeline: readonly unknown[],
  witness: ReviewWitness | null | undefined,
): number | undefined {
  if (!witness) return undefined;
  const times =
    witness.mode === "sticky"
      ? (members(pull.witnessComments, (comment) => comment, 100).values ?? [])
          .flatMap((comment) => stickySummary(comment, witness))
          .map(({ updated }) => updated)
      : timeline.flatMap((entry) => {
          const review = object(entry);
          return review?.__typename === "PullRequestReview" &&
            review.state !== "PENDING" &&
            isReviewer(review.author, witness)
            ? [instantMs(review.submittedAt)]
            : [];
        });
  return (
    times.reduce<number>((latest, time) => Math.max(latest, time ?? 0), 0) ||
    undefined
  );
}

export function reviewerFacts(
  pull: Json,
  timeline: readonly unknown[],
  witness: ReviewWitness | null | undefined,
  managedBase: string | undefined,
) {
  const reported = reviewerReportedAt(pull, timeline, witness);
  return {
    ...(managedBase === undefined ? {} : { managedBase }),
    ...(reported === undefined ? {} : { reviewerReportedAtMs: reported }),
    reviewerWitnessComplete:
      witness?.mode !== "sticky" ||
      members(pull.witnessComments, (comment) => comment, 100).complete,
  };
}
