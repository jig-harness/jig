// Scope: the severe findings that the configured reviewer reports for the head
// only in its summary, where no review thread carries them. They are read from
// the reviewer's own records in a known format. What does not read as that
// format is unreadable (null), and never passes for a summary without findings.
import type {
  MergePolicy,
  PullReadinessFacts,
  ReviewFinding,
  ReviewPoint,
} from "../core/pull-readiness.ts";
import { object } from "../server/wire.ts";
import {
  type BacklogEntry,
  decodeBacklog,
  parseBodyFindings,
} from "../../../../plugin/shared/review-summary/backlog.ts";
import {
  answerMarkers,
  FIX_DEPENDENT_OUTCOMES,
} from "../../../../plugin/shared/review-summary/answer-markers.ts";
import { dropped } from "../../../../plugin/shared/dropped.ts";
import { parseCodeRabbitBody } from "../../../../plugin/shared/review-summary/coderabbit-body.ts";
import { fingerprintOf } from "../../../../plugin/shared/review-summary/finding-fingerprint.ts";
import { withoutFencedExamples } from "../../../../plugin/shared/review-summary/markdown-examples.ts";
import {
  BUILTIN_FORMATS,
  jigSeverityOf,
  severityIn,
} from "../../../../plugin/shared/review-summary/severity.ts";
import { parseDeclaredUnanchored } from "../../../../plugin/shared/review-summary/unanchored.ts";
import { reviewerProfile } from "../../../../plugin/shared/reviewer-profiles.ts";
import type { ReviewPermission } from "./github-review-permission.ts";
import {
  currentSummaries,
  isReviewer,
  reviewsAtHead,
  unfencedLines,
} from "./github-review-witness.ts";
import { instantMs, text, type Json } from "./values.ts";

const SEVERITIES = ["blocker", "high", "medium", "low"];
/** The most findings one judgment keeps. */
const MAX_FINDINGS = 50;
/** What the publisher puts on every reply an agent wrote. Such a reply never
 * answers a finding by itself: only a person's word opens the merge. */
const AGENT_REPLY = "<!-- jig:reply ";

interface Summary {
  readonly body: string;
  readonly author: Json;
  /** Where a round answers it. Unknown when the read did not name it. */
  readonly point: ReviewPoint | undefined;
}

interface Located {
  readonly path: string;
  /** The last line it names. */
  readonly line: string | null;
}

interface Found extends Located {
  readonly fingerprint: string;
  readonly severity: string;
  /** Held from an earlier review, not judged again at this head. */
  readonly carried: boolean;
}

interface Held {
  readonly finding: ReviewFinding;
  readonly fingerprint: string;
  readonly carried: boolean;
  readonly point: ReviewPoint | undefined;
}

/** The reviewer's threads by where they stand. */
interface Anchors {
  /** Those posted at this head, or still open. */
  readonly posted: readonly Located[];
  /** Those still open. Each blocks a merge by itself. */
  readonly open: readonly Located[];
}

class Unreadable extends Error {
  override name = "Unreadable";
}

/** The comment that opened a thread, which says whose it is and where. */
function openingComment(thread: Json | undefined): Json {
  const comments = object(thread?.comments);
  const nodes = Array.isArray(comments?.nodes) ? comments.nodes : [];
  const isWhole = comments?.totalCount === nodes.length;
  return (isWhole && object(nodes[0])) || {};
}

function anchorsOf(
  threads: readonly unknown[],
  witness: NonNullable<MergePolicy["reviewWitness"]>,
  head: unknown,
): Anchors {
  const own = threads.map(object).flatMap((thread) => {
    const { reviewActor, path, line, originalLine, pullRequestReview } =
      openingComment(thread);
    if (typeof path !== "string" || !isReviewer(reviewActor, witness))
      return [];
    const at = line ?? originalLine;
    return [
      {
        at: { path, line: typeof at === "number" ? String(at) : null },
        isOpen: thread?.isResolved !== true,
        isOfHead: object(object(pullRequestReview)?.commit)?.oid === head,
      },
    ];
  });
  return {
    posted: own
      .filter(({ isOpen, isOfHead }) => isOpen || isOfHead)
      .map(({ at }) => at),
    open: own.filter(({ isOpen }) => isOpen).map(({ at }) => at),
  };
}

/** The findings that no thread stands for. A place is no identity, so threads
 * cover all the findings of one place or none of them. A thread without a line
 * can stand for any finding of its file. */
function withoutThread<T extends Located>(
  findings: readonly T[],
  anchors: readonly Located[],
): readonly T[] {
  const at = (path: string, line: string | null) =>
    anchors.filter((one) => one.path === path && one.line === line).length;
  const left = findings.filter(
    ({ path, line }) =>
      line === null ||
      at(path, line) <
        findings.filter((one) => one.path === path && one.line === line).length,
  );
  return left.filter(
    ({ path }) =>
      at(path, null) < left.filter((one) => one.path === path).length,
  );
}

function backlogOf(body: string): readonly BacklogEntry[] {
  const markers = [...unfencedLines(body)]
    .map((line) => line.replace(/(`+)[^`]*\1/g, ""))
    .filter((line) => /<!--\s*ai-review-backlog/i.test(line))
    .join("\n");
  if (markers && !/<!--\s*ai-review-backlog\s*:/.test(markers))
    throw new Unreadable("The held findings have another marker");
  return decodeBacklog(markers);
}

/** How many held findings the summary shows to a reader. */
function shownBacklog(body: string): number {
  const shown = /<b>Beyond this PR<\/b> — (\d+) finding/.exec(
    withoutFencedExamples(body),
  )?.[1];
  return Number(shown ?? 0);
}

function lastLine(line: number | null): string | null {
  return line === null ? null : String(line);
}

/** A summary in Jig's own format: its bullets, and the record of the findings
 * it holds. */
function inJigFormat(
  { body, author }: Summary,
  policy: MergePolicy,
  anchors: Anchors,
  head: unknown,
): readonly Found[] {
  const backlog = backlogOf(body);
  if (shownBacklog(body) > backlog.length)
    throw new Unreadable("The summary shows findings that it does not record");
  const login = String(author.login);
  const formats = [...(policy.severityFormats ?? []), ...BUILTIN_FORMATS];
  const bullets = withoutThread(
    parseBodyFindings(body).map((bullet) => ({
      ...bullet,
      line: lastLine(bullet.line),
      fingerprint: fingerprintOf(bullet.path, bullet.line, bullet.text),
    })),
    anchors.posted,
  );
  if (parseDeclaredUnanchored(body) > bullets.length)
    throw new Unreadable("The summary counts findings that it does not list");
  const fresh = new Set(bullets.map(({ fingerprint }) => fingerprint));
  const held = withoutThread(
    backlog.map((entry) => ({ ...entry, line: lastLine(entry.line) })),
    anchors.open,
  );
  return [
    ...bullets.map(({ path, line, fingerprint, text: written }) => {
      const severity = severityIn(written, login, formats);
      return {
        path,
        line,
        fingerprint,
        severity: severity === "unknown" ? jigSeverityOf(written) : severity,
        carried: false,
      };
    }),
    ...held.map((entry) => ({
      path: entry.path,
      line: entry.line,
      fingerprint: entry.fingerprint,
      severity: entry.severity.toLowerCase(),
      carried:
        !fresh.has(entry.fingerprint) &&
        entry.redetection !== "re-detected" &&
        entry.lastConfirmedSha !== head,
    })),
  ];
}

function inCodeRabbitFormat(
  { body, author }: Summary,
  policy: MergePolicy,
  { open }: Anchors,
): readonly Found[] {
  const { entries, declared, ids } = parseCodeRabbitBody(body);
  const read = new Set(entries.map(({ id }) => id));
  if (
    ids.some((id) => !read.has(id)) ||
    Object.entries(declared).some(
      ([section, count]) =>
        entries.filter((entry) => entry.section === section).length < count,
    )
  )
    throw new Unreadable("The review counts comments that cannot be read");
  const login = String(author.login);
  const formats = [...(policy.severityFormats ?? []), ...BUILTIN_FORMATS];
  return withoutThread(
    entries.map(({ section, path, lines, text: written }) => {
      const severity = severityIn(written, login, formats);
      return {
        path,
        line: lines.split("-").at(-1) ?? null,
        fingerprint: fingerprintOf(path, lines, written),
        // Its own word for a remark that asks for nothing.
        severity:
          severity === "unknown" && section === "nitpick" ? "low" : severity,
        carried: false,
      };
    }),
    open,
  );
}

function inReview(
  summary: Summary,
  policy: MergePolicy,
  anchors: Anchors,
  head: unknown,
): readonly Found[] {
  if (reviewerProfile(policy.reviewerApp ?? "")?.bodyFormat === "coderabbit")
    return inCodeRabbitFormat(summary, policy, anchors);
  const { body } = summary;
  if (!parseBodyFindings(body).length && !body.includes("ai-review-backlog"))
    throw new Unreadable("The review has a text of no known format");
  return inJigFormat(summary, policy, anchors, head);
}

/** The IDs and authors of the comments that carry the reviewer's records, in
 * the order of `witnessComments`. The shared query, whose answer the publisher
 * compares, names neither an ID nor an account's number. */
function commentActors(pull: Json) {
  const shown: unknown = object(pull.witnessComments)?.nodes;
  const named: unknown = object(pull.summaryComments)?.nodes;
  if (!Array.isArray(shown)) return [];
  const comments = shown.map((node) => object(node) ?? {});
  const names = Array.isArray(named) ? named.map(object) : [];
  return comments.map((comment, index) => {
    const name = names[index];
    const author = object(name?.author);
    const isSame =
      names.length === comments.length &&
      name?.createdAt === comment.createdAt &&
      author?.login === object(comment.author)?.login;
    return {
      comment,
      ...(isSame ? { id: text(name?.id, 128), actor: author } : {}),
    };
  });
}

function stickySummaries(
  pull: Json,
  witness: NonNullable<MergePolicy["reviewWitness"]>,
): readonly Summary[] {
  const known = commentActors(pull);
  const current = currentSummaries(pull, witness);
  if (!current.length) throw new Unreadable("The summary is not there");
  return current.map((comment) => {
    const id = known.find((one) => one.comment === comment)?.id;
    const revision = instantMs(comment.updatedAt);
    return {
      body: String(comment.body),
      author: object(comment.author) ?? {},
      // An edit of the summary is something new to answer.
      point: id && revision ? { id, revision } : undefined,
    };
  });
}

function reviewSummaries(
  pull: Json,
  timeline: readonly unknown[],
  witness: NonNullable<MergePolicy["reviewWitness"]>,
): readonly Summary[] {
  const nodes: unknown = object(pull.reviewBodies)?.nodes;
  const bodies = Array.isArray(nodes) ? nodes.map(object) : [];
  const current = reviewsAtHead(pull, timeline, witness);
  if (!current.length) throw new Unreadable("The review is not there");
  return current.flatMap((review) => {
    const id = text(review.id, 128);
    const body = bodies.find((one) => id && one?.id === id)?.body;
    if (typeof body !== "string")
      throw new Unreadable("A review of this head has no text to read");
    if (!body.trim()) return [];
    return [
      {
        body,
        author: object(review.author) ?? {},
        point: id ? { id, revision: 1 } : undefined,
      },
    ];
  });
}

/** The severe findings of the reviewer's summaries of this head that stand in
 * no thread, or null when one of the summaries cannot be read. */
function severeInSummary(
  pull: Json,
  threads: readonly unknown[],
  timeline: readonly unknown[],
  policy: MergePolicy,
): readonly Held[] | null {
  const witness = policy.reviewWitness;
  if (!witness) return [];
  const head = pull.headRefOid;
  const anchors = anchorsOf(threads, witness, head);
  const isSticky = witness.mode === "sticky";
  try {
    const summaries = isSticky
      ? stickySummaries(pull, witness)
      : reviewSummaries(pull, timeline, witness);
    const read = isSticky ? inJigFormat : inReview;
    return summaries.flatMap((summary) =>
      read(summary, policy, anchors, head).flatMap(
        ({ severity, path, line, fingerprint, carried }) => {
          if (!SEVERITIES.includes(severity))
            throw new Unreadable("A finding has no known severity");
          return severity === "blocker" || severity === "high"
            ? [
                {
                  finding: { severity, path, line },
                  fingerprint,
                  carried,
                  point: summary.point,
                },
              ]
            : [];
        },
      ),
    );
  } catch (error) {
    // Each parser throws on a record that it does not fully understand.
    dropped(error, "an unreadable review summary is never ready");
    return null;
  }
}

/** Who answered which finding, by the marker that a triage leaves. A decline
 * stands for as long as the finding does. A fix answers only what the reviewer
 * carried along without looking again, and only at the head it names. */
function answersIn(pull: Json) {
  return commentActors(pull).flatMap(({ comment, actor }) => {
    const { body } = comment;
    if (
      actor?.__typename !== "User" ||
      typeof body !== "string" ||
      body.includes(AGENT_REPLY)
    )
      return [];
    return [...answerMarkers(body)].map(({ fingerprint, sha, outcome }) => ({
      actor,
      answers: (held: Held) =>
        held.fingerprint === fingerprint &&
        (sha === ""
          ? !FIX_DEPENDENT_OUTCOMES.has(outcome)
          : held.carried && sha === pull.headRefOid),
    }));
  });
}

async function unanswered(
  held: readonly Held[],
  pull: Json,
  permission: ReviewPermission,
): Promise<readonly Held[]> {
  if (!held.length) return held;
  const answers = answersIn(pull);
  const left: Held[] = [];
  for (const one of held) {
    let isAnswered = false;
    for (const { actor, answers: isAnswer } of answers)
      if (isAnswer(one) && (await permission.read(actor)) !== undefined) {
        isAnswered = true;
        break;
      }
    if (!isAnswered) left.push(one);
  }
  return left;
}

function withPoints(
  points: PullReadinessFacts["points"],
  held: readonly Held[],
): PullReadinessFacts["points"] {
  if (!points) return points;
  const all = new Map(points.map((point) => [point.id, point]));
  for (const { point } of held)
    if (point && !all.has(point.id)) all.set(point.id, point);
  return [...all.values()].sort((one, other) => (one.id < other.id ? -1 : 1));
}

/** Add what the reviewer reports only in its summary of this head. A head that
 * it has not reviewed yet waits for that review instead. */
export async function withSummaryFindings<
  T extends Pick<PullReadinessFacts, "points" | "policy" | "reviewedHead">,
>(
  readiness: T,
  pull: Json,
  threads: readonly unknown[],
  timeline: readonly unknown[],
  permission: ReviewPermission,
): Promise<T & Pick<PullReadinessFacts, "reviewFindings">> {
  const { policy, reviewedHead, points } = readiness;
  if (!policy?.reviewWitness || !reviewedHead) return readiness;
  const severe = severeInSummary(pull, threads, timeline, policy);
  if (!severe) return { ...readiness, reviewFindings: null };
  const held = await unanswered(severe, pull, permission);
  return {
    ...readiness,
    reviewFindings: held.slice(0, MAX_FINDINGS).map(({ finding }) => finding),
    points: withPoints(points, held),
  };
}
