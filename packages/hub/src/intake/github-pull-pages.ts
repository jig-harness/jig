// Scope: the pages of one pull, which must all describe one comparison.
// Every list a call needs is gathered across its pages, and the same page
// shape is kept for the combined read.
import {
  checkPageEvidence,
  type PullCheckPage,
} from "@jig/protocol/merge-readiness";
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import { pullFacts } from "./github-facts.ts";
import {
  againstBaseTip,
  comparisonMoved,
  namedReviewers,
  readReadiness,
  reviewPoints,
  sameAcrossPages,
} from "./github-readiness.ts";
import { reviewerFacts } from "./github-review-witness.ts";
import { Gathered, nodesOf } from "./graphql.ts";
import { type ReadOutcome, type TargetAnswer, unread } from "./read.ts";
import type { Json } from "./values.ts";

/** What every page of one pull must agree on: both compared commits, the base
 * branch, and that nothing else about the pull changed. */
export function pullComparison(pull: Json): string {
  return JSON.stringify([
    pull.headRefOid,
    pull.headRefName,
    object(pull.headRepository)?.databaseId,
    pull.baseRefOid,
    pull.baseRefName,
    pull.updatedAt,
  ]);
}

export interface PageCursors {
  readonly threads: string | null;
  readonly history: string | null;
  readonly checks?: string | null;
  readonly baseChecks?: string | null;
}

/** One located page of the pull. */
export interface PullPageFound {
  readonly item: Json;
  readonly repo: string;
  readonly partial: boolean;
  readonly managedBase: string | undefined;
  readonly policy: unknown;
}

export interface PullReadSession {
  readonly forgeId: string;
  readonly repository: { readonly repositoryId: string };
  readonly pages: { readonly startedAtMs: number };
}

const cursorOf = (list: Gathered) => (list.done ? null : list.cursor);
const targetOf = (side: unknown) => object(object(side)?.target);
const contextsOf = (side: unknown) =>
  object(targetOf(side)?.statusCheckRollup)?.contexts;

function firstCheckPage(ref: unknown) {
  const target = targetOf(ref);
  const contexts = object(contextsOf(ref));
  return JSON.stringify([
    target?.statusCheckRollup === null,
    checkPageEvidence(contexts),
  ]);
}

function readinessSnapshot(pull: Json, policy: unknown) {
  const { checks: _checks, ...core } = sameAcrossPages(
    readReadiness(pull, policy),
  );
  return JSON.stringify([core, pull.isDraft, pull.state, pull.reviewDecision]);
}

class CheckPages {
  readonly #gathered = new Gathered();
  #last: Json | undefined;
  readonly pages: PullCheckPage[] = [];
  unread = false;

  readonly #ref: PullCheckPage["ref"];

  constructor(ref: PullCheckPage["ref"]) {
    this.#ref = ref;
  }

  get cursor() {
    return this.unread ? null : cursorOf(this.#gathered);
  }

  take(side: unknown, cursor: string | null): boolean {
    const contexts = object(contextsOf(side));
    if (!contexts && cursor === null) return true;
    if (!this.#gathered.add(contexts)) {
      this.unread = true;
      return false;
    }
    this.pages.push({ ref: this.#ref, cursor, contexts });
    this.#last = contexts;
    return true;
  }

  combine(side: unknown): unknown {
    if (!this.#last) return side;
    const target = targetOf(side);
    return {
      ...object(side),
      target: {
        ...target,
        statusCheckRollup: {
          ...object(target?.statusCheckRollup),
          contexts: { ...this.#last, nodes: this.#gathered.nodes },
        },
      },
    };
  }
}

/** What a page of review threads says that can change without a trace in the
 * pull's own time of change, and whether another page follows it. */
export function threadEvidence(connection: unknown): string {
  return JSON.stringify([
    object(object(connection)?.pageInfo)?.hasNextPage,
    nodesOf(connection)?.map((node) => {
      const thread = object(node);
      return [
        thread?.id,
        thread?.isResolved,
        object(thread?.comments)?.totalCount,
      ];
    }),
  ]);
}

/** What the last request of a read in parts compares, next to its pages. */
export const PULL_REPLAY_FIELDS =
  "number updatedAt state isDraft reviewDecision headRefOid headRefName baseRefOid baseRefName baseRef { target { oid } }";

/** What the second request for the checks shows of the pull itself. */
export const CHECK_REPLAY_FIELDS = [
  "updatedAt",
  "state",
  "isDraft",
  "headRefOid",
  "baseRefName",
] as const;

const SAME_PULL_FIELDS = [
  ...CHECK_REPLAY_FIELDS,
  "reviewDecision",
  "headRefName",
] as const;

/** Whether `now` still shows the pull that was read. The tip of the base
 * stands in for `baseRefOid` where the read asked for it. */
export function isSamePull(
  now: Json,
  pull: Json,
  fields: readonly string[] = SAME_PULL_FIELDS,
): boolean {
  const base =
    "baseRef" in pull && pull.state === "OPEN"
      ? targetOf(now.baseRef)?.oid
      : now.baseRefOid;
  return (
    base === pull.baseRefOid &&
    fields.every((field) => now[field] === pull[field])
  );
}

export interface ThreadPage {
  readonly cursor: string | null;
  readonly evidence: string;
}

/** The pages of one pull, which must all describe one comparison. */
export class PullRead<F extends PullPageFound> {
  threads = new Gathered();
  #threadPages: ThreadPage[] = [];
  #timeline = new Gathered();
  readonly #head = new CheckPages("headRef");
  readonly #base = new CheckPages("baseRef");
  #first: F | undefined;
  #compared: string | undefined;
  #core: string | undefined;
  #baseChanged = false;
  #headFailed: boolean | undefined;
  #partial = false;
  #lastThreads: Json | undefined;

  readonly #managed: boolean;

  constructor(managed: boolean) {
    this.#managed = managed;
  }

  get timeline(): readonly unknown[] {
    return this.#timeline.nodes;
  }

  get first() {
    return this.#first;
  }

  /** Take the pull with the rest of what it closes, once every page is in. */
  complete(item: Json): void {
    if (this.#first) this.#first = { ...this.#first, item };
  }

  /** The pages of review threads that this read holds, in order. */
  get threadPages(): readonly ThreadPage[] {
    return this.#threadPages;
  }

  /** The pull as one page shows it. */
  #shown({ item }: F): Json {
    return this.#managed || "baseRef" in item
      ? againstBaseTip(item)
      : { ...item, mergeable: "UNKNOWN" };
  }

  /** Whether a page asked for with `cursors` still describes this pull. A pull
   * without readiness then takes its other facts from that page, because
   * nothing else tells that they are the same. */
  stillShows(found: F, cursors: PageCursors): boolean {
    const pull = this.#shown(found);
    if (pullComparison(pull) !== this.#compared) return false;
    this.#partial ||= found.partial;
    if (this.#managed)
      return (
        this.#sameManagedPage(pull, found.policy, cursors) &&
        // No further page may follow that would find the base's checks moved.
        !(this.#baseChanged && !this.#head.cursor && this.#headFailedCheck())
      );
    this.#first = { ...found, item: pull };
    return true;
  }

  /** Take over the threads and reviews of an earlier read of the same
   * comparison. Its checks may have moved since, so they are read again. */
  adopt(earlier: PullRead<F>): void {
    if (earlier.#compared !== this.#compared) return;
    this.threads = earlier.threads;
    this.#threadPages = earlier.#threadPages;
    this.#lastThreads = earlier.#lastThreads;
    this.#timeline = earlier.#timeline;
    this.#partial ||= earlier.#partial;
  }

  firstRequest(): PageCursors {
    return {
      threads: null,
      history: null,
      ...(this.#managed ? { checks: null, baseChecks: null } : {}),
    };
  }

  #sameManagedPage(pull: Json, policy: unknown, cursors: PageCursors): boolean {
    if (comparisonMoved(pull)) return false;
    const core = readinessSnapshot(pull, policy);
    this.#core ??= core;
    if (core !== this.#core) return false;
    const first = this.#first?.item;
    if (!first) return true;
    if (!cursors.baseChecks)
      this.#baseChanged ||=
        firstCheckPage(pull.baseChecksRef) !==
        firstCheckPage(first.baseChecksRef);
    // A repeated first page still has to describe the same checks.
    return (
      !!cursors.checks ||
      firstCheckPage(pull.headRef) === firstCheckPage(first.headRef)
    );
  }

  #manageChecks(
    pull: Json,
    cursors: PageCursors,
    first: boolean,
  ): CoverageGapReason | undefined {
    if (
      (first || cursors.checks) &&
      !this.#head.take(pull.headRef, cursors.checks ?? null)
    )
      return "incomplete-read";
    if (first || cursors.baseChecks)
      this.#base.take(pull.baseChecksRef, cursors.baseChecks ?? null);
    if (
      (!this.#base.unread && !this.#baseChanged) ||
      this.#head.cursor ||
      !this.#headFailedCheck()
    )
      return undefined;
    return this.#base.unread ? "incomplete-read" : "source-moved";
  }

  /** Take the connections advanced by this request. Completed lists can be
   * returned again by GitHub at their first page. */
  take(found: F, cursors: PageCursors): CoverageGapReason | undefined {
    const pull = this.#shown(found);
    const compared = pullComparison(pull);
    const first = this.#first === undefined;
    if (!first && compared !== this.#compared) return "source-moved";
    if (this.#managed && !this.#sameManagedPage(pull, found.policy, cursors))
      return "source-moved";
    this.#first ??= { ...found, item: pull };
    this.#compared = compared;
    this.#partial ||= found.partial;
    if (!this.threads.done) {
      if (!this.threads.add(pull.reviewThreads)) return "incomplete-read";
      this.#lastThreads = object(pull.reviewThreads);
      this.#threadPages.push({
        cursor: cursors.threads,
        evidence: threadEvidence(pull.reviewThreads),
      });
    }
    if (!this.#timeline.add(pull.timelineItems)) return "incomplete-read";
    return this.#managed ? this.#manageChecks(pull, cursors, first) : undefined;
  }

  #combined(): Json {
    const first = this.#first?.item ?? {};
    const headRef = this.#head.combine(first.headRef);
    const baseChecksRef = this.#base.combine(first.baseChecksRef);
    return {
      ...first,
      ...(headRef === first.headRef ? {} : { headRef }),
      ...(baseChecksRef === first.baseChecksRef ? {} : { baseChecksRef }),
      ...(this.#lastThreads
        ? { reviewThreads: { ...this.#lastThreads, nodes: this.threads.nodes } }
        : {}),
    };
  }

  #headFailedCheck(): boolean {
    this.#headFailed ??=
      readReadiness(this.#combined(), this.#first?.policy).checks?.some(
        ({ status }) => status === "failed",
      ) ?? false;
    return this.#headFailed;
  }

  /** Recheck a paged rollup and any gathered base checks used alongside it. */
  checkPages(): readonly PullCheckPage[] {
    const base =
      this.#base.pages.length && this.#headFailedCheck()
        ? this.#base.pages
        : [];
    if (this.#head.pages.length < 2 && base.length < 2) return [];
    return [...this.#head.pages, ...base];
  }

  /** Advance every independent connection in the same request. Read base
   * pages alongside head pages while a late failure is still possible. */
  nextRequest(): PageCursors | undefined {
    const threads = cursorOf(this.threads);
    const history = cursorOf(this.#timeline);
    const checks = this.#head.cursor;
    const base = this.#base.cursor;
    const baseChecks =
      base && (checks || this.#headFailedCheck()) ? base : null;
    if (!threads && !history && !checks && !baseChecks) return undefined;
    return {
      threads,
      history,
      ...(this.#managed ? { checks, baseChecks } : {}),
    };
  }

  finish(session: PullReadSession, found: F): ReadOutcome<TargetAnswer> {
    const combined = this.#combined();
    const readiness = this.#managed
      ? readReadiness(combined, found.policy)
      : undefined;
    const facts = pullFacts(
      {
        pull: combined,
        threads: this.threads.nodes,
        timeline: this.#timeline.nodes,
        reviewers: this.#managed ? namedReviewers(found.policy) : undefined,
      },
      {
        forgeId: session.forgeId,
        repositoryId: session.repository.repositoryId,
        repo: found.repo,
        partial: this.#partial,
        observedAtMs: session.pages.startedAtMs,
      },
    );
    if (!facts) return unread("invalid-reply");
    return ok(
      readiness
        ? {
            ...facts,
            pullReadiness: {
              ...readiness,
              ...reviewerFacts(
                combined,
                this.#timeline.nodes,
                readiness.policy?.reviewWitness,
                found.managedBase,
              ),
              points: reviewPoints(combined, this.threads.nodes),
            },
          }
        : facts,
    );
  }
}
