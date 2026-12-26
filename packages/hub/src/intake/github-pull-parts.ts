// Scope: one pull read over all its pages, in parts when one read is not long
// enough for them. What a cut-off read gathered is kept in memory, and the next
// read of the pull goes on from there. It asks the source again whether the
// earlier pages still hold, so what it answers is as fresh as itself.
import {
  MAX_PULL_READ_REQUESTS,
  PULL_CHECK_REPLAY_OPERATION,
  pullCheckReplay,
} from "@jig/protocol/merge-readiness";
import { measureLoopWork } from "../adapters/loop-stalls.ts";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import {
  CHECK_REPLAY_FIELDS,
  isSamePull,
  type PageCursors,
  PULL_REPLAY_FIELDS,
  type PullPageFound,
  PullRead,
  threadEvidence,
  type ThreadPage,
} from "./github-pull-pages.ts";
import {
  type PageRequest,
  type ReadOutcome,
  type TargetAnswer,
  unread,
} from "./read.ts";
import type { Json } from "./values.ts";

type Absent = Extract<TargetAnswer, { readonly kind: "absent" }>;
type FoundPage = PullPageFound & { readonly kind: "item" };

/** What the reader does for one pull in one read. */
export interface PullAsk<F extends FoundPage> {
  /** Names the pull, and whether its readiness is read. */
  readonly key: string;
  readonly managed: boolean;
  page(cursors: PageCursors): Promise<ReadOutcome<F | Absent>>;
  /** Ask for the pull with another query. */
  replay(request: PageRequest): Promise<ReadOutcome<unknown>>;
  finish(found: F, read: PullRead<F>): Promise<ReadOutcome<TargetAnswer>>;
  /** The authority generation that the pages of this read came under. */
  generation(): number | undefined;
  /** Whether time or the way to the source ended the read, not the answer. */
  isCutShort(answer: ReadOutcome<unknown>): boolean;
}

interface Part<F extends FoundPage> {
  readonly read: PullRead<F>;
  requests: number;
  /** How many of its pages of threads an earlier read got. */
  readonly earlierThreads: number;
  /** Only its checks moved, so the next read gets them from the first page. */
  haveChecksMoved?: boolean;
  /** When the pages that it took over were first kept. Going on with them does
   * not make them younger. */
  readonly keptAtMs?: number | undefined;
}

interface KeptPart<F extends FoundPage> extends Part<F> {
  readonly generation: number | undefined;
  readonly keptAtMs: number;
}

/** After this long, more has usually changed than a part saves. */
const KEPT_MS = 3_600_000;
const MAX_KEPT = 20;

/** The cut-off reads that wait for their next part. */
export function createPullParts<F extends FoundPage>(nowMs: () => number) {
  const parts = new Map<string, KeptPart<F>>();
  return {
    /** A read owns the part that it goes on with. */
    take(key: string): KeptPart<F> | undefined {
      const part = parts.get(key);
      parts.delete(key);
      const age = nowMs() - (part?.keptAtMs ?? 0);
      return age >= 0 && age < KEPT_MS ? part : undefined;
    },
    keep(key: string, part: Part<F>, generation: number | undefined): void {
      const keptAtMs = part.keptAtMs ?? nowMs();
      parts.delete(key);
      parts.set(key, { ...part, generation, keptAtMs });
      const [oldest] = parts.keys();
      if (parts.size > MAX_KEPT && oldest !== undefined) parts.delete(oldest);
    },
  };
}

export type PullParts<F extends FoundPage> = ReturnType<
  typeof createPullParts<F>
>;

export function pullReadFailure(reason: CoverageGapReason, managed: boolean) {
  const answer = unread(reason);
  return reason === "source-moved" && managed
    ? {
        ...answer,
        failure: { ...answer.failure, retireReadiness: true as const },
      }
    : answer;
}

export const THREAD_REPLAY_OPERATION = "JigPullThreadReplay";

/** Ask for pages of review threads again, only for what can change unseen. */
function threadReplay(pages: readonly ThreadPage[]): PageRequest {
  const declared = pages.map((_, index) => `$threads${index}: String`);
  const fields = pages.map(
    (_, index) =>
      `threadPage${index}: reviewThreads(first: 100, after: $threads${index}) { nodes { id isResolved comments { totalCount } } pageInfo { hasNextPage } }`,
  );
  return {
    operation: THREAD_REPLAY_OPERATION,
    query: `query ${THREAD_REPLAY_OPERATION}($owner: String!, $name: String!, $number: Int!, ${declared.join(", ")}) {
      repository(owner: $owner, name: $name) {
        databaseId nameWithOwner
        owner { ... on User { databaseId } ... on Organization { databaseId } }
        pullRequest(number: $number) {
          ${PULL_REPLAY_FIELDS}
          ${fields.join("\n")}
        }
      }
    }`,
    variables: Object.fromEntries(
      pages.map(({ cursor }, index) => [`threads${index}`, cursor]),
    ),
  };
}

async function verifyThreads<F extends FoundPage>(
  ask: PullAsk<F>,
  pull: Json,
  pages: readonly ThreadPage[],
): Promise<ReadOutcome<void>> {
  if (pages.length === 0) return ok(undefined);
  const answer = await ask.replay(threadReplay(pages));
  if (!answer.ok) return answer;
  const now = object(answer.value);
  if (!now) return unread("incomplete-read");
  const isSame = measureLoopWork(
    () =>
      isSamePull(now, pull) &&
      pages.every(
        ({ evidence }, index) =>
          threadEvidence(now[`threadPage${index}`]) === evidence,
      ),
  );
  return isSame ? ok(undefined) : pullReadFailure("source-moved", ask.managed);
}

async function verifyChecks<F extends FoundPage>(
  ask: PullAsk<F>,
  pull: Json,
  part: Part<F>,
): Promise<ReadOutcome<void>> {
  const pages = part.read.checkPages();
  if (!pages.length) return ok(undefined);
  if (part.requests >= MAX_PULL_READ_REQUESTS) return unread("incomplete-read");
  const { query, variables, compare } = measureLoopWork(() =>
    pullCheckReplay(pull, pages),
  );
  const operation = PULL_CHECK_REPLAY_OPERATION;
  const answer = await ask.replay({ operation, query, variables });
  if (!answer.ok) return answer;
  return measureLoopWork(() => {
    switch (compare(answer.value)) {
      case "same":
        return ok(undefined);
      case "changed":
        part.haveChecksMoved = isSamePull(
          object(answer.value) ?? {},
          pull,
          CHECK_REPLAY_FIELDS,
        );
        return pullReadFailure("source-moved", true);
      case "incomplete":
        return unread("incomplete-read");
    }
  });
}

async function gatherPages<F extends FoundPage>(
  ask: PullAsk<F>,
  part: Part<F>,
): Promise<ReadOutcome<void>> {
  const { read } = part;
  let next = read.nextRequest();
  for (; part.requests < MAX_PULL_READ_REQUESTS && next; part.requests += 1) {
    const located = await ask.page(next);
    if (!located.ok) return located;
    // A pull that disappears between two pages settles nothing.
    if (located.value.kind === "absent")
      return pullReadFailure("source-moved", ask.managed);
    const item = located.value;
    const cursors = next;
    const broken = measureLoopWork(() => read.take(item, cursors));
    if (broken) return pullReadFailure(broken, ask.managed);
    next = measureLoopWork(() => read.nextRequest());
  }
  return next ? unread("incomplete-read") : ok(undefined);
}

/** Read what is left of the pull, and check what an earlier read got. */
async function complete<F extends FoundPage>(
  ask: PullAsk<F>,
  part: Part<F>,
): Promise<ReadOutcome<TargetAnswer>> {
  const gathered = await gatherPages(ask, part);
  if (!gathered.ok) return gathered;
  const { read, earlierThreads } = part;
  const found = read.first;
  if (!found) return unread("incomplete-read");
  const checks = await verifyChecks(ask, found.item, part);
  if (!checks.ok) return checks;
  const earlier = read.threadPages.slice(0, earlierThreads);
  const threads = await verifyThreads(ask, found.item, earlier);
  return threads.ok ? await ask.finish(found, read) : threads;
}

/** How a kept part goes on: with a page that fits it, or not at all. */
type Continued<F extends FoundPage> =
  | { readonly kind: "on"; readonly part: Part<F> }
  | { readonly kind: "failed"; readonly answer: ReadOutcome<never> }
  /** The pull moved. `first` is its first page now, if that was asked for. */
  | {
      readonly kind: "moved";
      readonly first?: ReadOutcome<F | Absent> | undefined;
    };

async function goOn<F extends FoundPage>(
  ask: PullAsk<F>,
  { read: kept, requests, generation, keptAtMs }: KeptPart<F>,
  firstPage: ReadOutcome<F | Absent> | undefined,
): Promise<Continued<F>> {
  const read: PullRead<F> = kept;
  const earlierThreads = read.threadPages.length;
  const next = firstPage ? undefined : read.nextRequest();
  const cursors = next ?? read.firstRequest();
  const page = firstPage ?? (await ask.page(cursors));
  if (!page.ok) return { kind: "failed", answer: page };
  const first = next ? undefined : page;
  const { value } = page;
  const step = measureLoopWork(() => {
    if (
      value.kind === "absent" ||
      ask.generation() !== generation ||
      !read.stillShows(value, cursors)
    )
      return { kind: "moved" as const };
    return { kind: "checked" as const, broken: next && read.take(value, next) };
  });
  if (step.kind === "moved") return { kind: "moved", first };
  const { broken } = step;
  if (broken === "source-moved") return { kind: "moved" };
  if (broken)
    return { kind: "failed", answer: pullReadFailure(broken, ask.managed) };
  const asked = requests + (next ? 1 : 0);
  const part = { read, requests: asked, earlierThreads, keptAtMs };
  return { kind: "on", part };
}

/** Begin with the first page. The threads and reviews that an earlier read got
 * are taken over when they are of the same comparison. */
async function begin<F extends FoundPage>(
  ask: PullAsk<F>,
  firstPage: ReadOutcome<F | Absent> | undefined,
  earlier: KeptPart<F> | undefined,
): Promise<ReadOutcome<Part<F> | Absent>> {
  const read = new PullRead<F>(ask.managed);
  const cursors = read.firstRequest();
  const first = firstPage ?? (await ask.page(cursors));
  if (!first.ok) return first;
  if (first.value.kind === "absent") return ok(first.value);
  const item = first.value;
  const broken = measureLoopWork(() => read.take(item, cursors));
  if (broken) return pullReadFailure(broken, ask.managed);
  if (!earlier || earlier.generation !== ask.generation())
    return ok({ read, requests: 1, earlierThreads: 0 });
  measureLoopWork(() => read.adopt(earlier.read));
  const isTaken = read.threads === earlier.read.threads;
  const earlierThreads = isTaken ? read.threadPages.length : 0;
  const keptAtMs = isTaken ? earlier.keptAtMs : undefined;
  return ok({ read, requests: 1, earlierThreads, keptAtMs });
}

async function partOf<F extends FoundPage>(
  ask: PullAsk<F>,
  continued: Continued<F>,
  kept: KeptPart<F> | undefined,
): Promise<ReadOutcome<Part<F> | Absent>> {
  switch (continued.kind) {
    case "on":
      return ok(continued.part);
    case "failed":
      return continued.answer;
    case "moved":
      return await begin(ask, continued.first, kept);
  }
}

/** Read one pull. `firstPage` is its first page when a shared request already
 * brought it. */
export async function gatherPull<F extends FoundPage>(
  ask: PullAsk<F>,
  parts: PullParts<F>,
  firstPage?: ReadOutcome<F | Absent>,
): Promise<ReadOutcome<TargetAnswer>> {
  const { key } = ask;
  const kept = parts.take(key);
  const continued: Continued<F> =
    kept && !kept.haveChecksMoved
      ? await goOn(ask, kept, firstPage)
      : { kind: "moved", first: firstPage };
  const begun = await partOf(ask, continued, kept);
  if (!begun.ok) {
    if (kept && ask.isCutShort(begun)) parts.keep(key, kept, kept.generation);
    return begun;
  }
  if ("kind" in begun.value) return ok(begun.value);
  const part = begun.value;
  const answer = await complete(ask, part);
  // A pull of one page would only be read again.
  if (
    part.haveChecksMoved ||
    (!answer.ok &&
      ask.isCutShort(answer) &&
      (part.requests > 1 ||
        part.earlierThreads > 1 ||
        part.read.nextRequest() !== undefined))
  )
    parts.keep(key, part, ask.generation());
  return answer;
}
