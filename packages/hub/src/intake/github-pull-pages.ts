// Scope: the pages of one pull, which must all describe one comparison.
// Every list a call needs is gathered across its pages, and the same page
// shape is kept for the combined read.
import { ok } from "../core/outcome.ts";
import { object } from "../server/wire.ts";
import type { CoverageGapReason } from "../storage/source-model.ts";
import { pullFacts } from "./github-facts.ts";
import {
  againstBaseTip,
  comparisonMoved,
  readReadiness,
  reviewPoints,
  sameAcrossPages,
} from "./github-readiness.ts";
import { Gathered } from "./graphql.ts";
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

export type PagePhase = "first" | "lists" | "head-checks" | "base-checks";

/** The pages of one pull, which must all describe one comparison. */
export interface PullPageFound {
  readonly item: Json;
  readonly repo: string;
  readonly partial: boolean;
  readonly policy: unknown;
}

export interface PullReadSession {
  readonly forgeId: string;
  readonly repository: { readonly repositoryId: string };
  readonly pages: { readonly startedAtMs: number };
}

export class PullRead {
  readonly threads = new Gathered();
  readonly timeline = new Gathered();
  readonly #headChecks = new Gathered();
  readonly #baseChecks = new Gathered();
  #headPaging = false;
  #basePaging = false;
  #headChecked = false;
  #headFailed = false;
  #first: Json | undefined;
  #firstFound: PullPageFound | undefined;
  #policy: unknown;
  #compared: string | undefined;
  #core: string | undefined;
  #listedSnapshot: string | undefined;
  #partial = false;
  #lastThreads: unknown;
  #lastHeadChecks: unknown;
  #lastBaseChecks: unknown;

  readonly #managed: boolean;

  constructor(managed: boolean) {
    this.#managed = managed;
  }

  #snapshot(pull: Json, policy: unknown, ignoreChecks: boolean): string {
    const core = sameAcrossPages(readReadiness(pull, policy));
    if (!ignoreChecks)
      return JSON.stringify([
        core,
        pull.isDraft,
        pull.state,
        pull.reviewDecision,
      ]);
    const { checks: _checks, ...rest } = core;
    return JSON.stringify([
      rest,
      pull.isDraft,
      pull.state,
      pull.reviewDecision,
    ]);
  }

  #contexts(pull: Json, which: "head" | "base"): unknown {
    const side = which === "head" ? pull.headRef : pull.baseChecksRef;
    const target = object(object(side)?.target);
    const rollup = target?.statusCheckRollup;
    if (rollup === null || rollup === undefined) return undefined;
    return object(object(rollup)?.contexts);
  }

  /** The first page of a list whose next page is read later. */
  #takeFirstChecks(pull: Json): boolean {
    const head = this.#contexts(pull, "head");
    if (head !== undefined) {
      if (!this.#headChecks.add(head)) return false;
      this.#lastHeadChecks = head;
      this.#headPaging = !this.#headChecks.done;
    }
    const base = this.#contexts(pull, "base");
    if (base !== undefined) {
      if (!this.#baseChecks.add(base)) return false;
      this.#lastBaseChecks = base;
      this.#basePaging = !this.#baseChecks.done;
    }
    return true;
  }

  #takeList(pull: Json, first: boolean): boolean {
    if (first || !this.threads.done) {
      if (!this.threads.add(pull.reviewThreads)) return false;
      this.#lastThreads = pull.reviewThreads;
    }
    if (first || !this.timeline.done) {
      if (!this.timeline.add(pull.timelineItems)) return false;
    }
    return true;
  }

  #takeConnection(pull: Json, which: "head" | "base"): boolean {
    const contexts = this.#contexts(pull, which);
    const gathered = which === "head" ? this.#headChecks : this.#baseChecks;
    if (contexts === undefined || !gathered.add(contexts)) return false;
    if (which === "head") {
      this.#lastHeadChecks = contexts;
      this.#headPaging = !gathered.done;
    } else {
      this.#lastBaseChecks = contexts;
      this.#basePaging = !gathered.done;
    }
    return true;
  }

  /** The page as this read compares it. */
  compared<F extends PullPageFound>(found: F): F {
    return this.#managed || "baseRef" in found.item
      ? { ...found, item: againstBaseTip(found.item) }
      : { ...found, item: { ...found.item, mergeable: "UNKNOWN" } };
  }

  /** Take one page. Answers why the pages are not whole, if they are not. */
  take<F extends PullPageFound>(
    found: F,
    phase: PagePhase,
  ): CoverageGapReason | undefined {
    const { item: pull, partial, policy } = found;
    if (phase === "first") {
      this.#first = pull;
      this.#firstFound = found;
      this.#policy = policy;
      this.#compared = pullComparison(pull);
      this.#core = this.#snapshot(pull, policy, true);
      this.#listedSnapshot = this.#snapshot(pull, policy, false);
      this.#partial = partial;
      if (!this.#takeList(pull, true)) return "incomplete-read";
      if (this.#managed && !this.#takeFirstChecks(pull))
        return "incomplete-read";
      return undefined;
    }
    if (pullComparison(pull) !== this.#compared) return "source-moved";
    if (this.#managed) {
      if (comparisonMoved(pull)) return "source-moved";
      const checkPage = phase === "head-checks" || phase === "base-checks";
      if (
        this.#snapshot(pull, policy, checkPage) !==
        (checkPage ? this.#core : this.#listedSnapshot)
      )
        return "source-moved";
    }
    this.#partial ||= partial;
    if (phase === "lists")
      return this.#takeList(pull, false) ? undefined : "incomplete-read";
    return this.#takeConnection(pull, phase === "head-checks" ? "head" : "base")
      ? undefined
      : "incomplete-read";
  }

  /** The first page with every page of the checks and threads gathered. */
  #combined(): Json {
    const first = this.#first ?? {};
    const headRef = this.#withChecks(first.headRef, "head");
    const baseChecksRef = this.#withChecks(first.baseChecksRef, "base");
    const threads = object(first.reviewThreads);
    const lastThreads = object(this.#lastThreads);
    return {
      ...first,
      ...(headRef === first.headRef ? {} : { headRef }),
      ...(baseChecksRef === first.baseChecksRef ? {} : { baseChecksRef }),
      ...(threads && lastThreads
        ? { reviewThreads: { ...lastThreads, nodes: this.threads.nodes } }
        : {}),
    };
  }

  #withChecks(side: unknown, which: "head" | "base"): unknown {
    const target = object(object(side)?.target);
    const rollup = object(target?.statusCheckRollup);
    if (!target || !rollup) return side;
    const firstContexts = object(rollup.contexts);
    const last = object(
      which === "head" ? this.#lastHeadChecks : this.#lastBaseChecks,
    );
    if (!firstContexts || !last) return side;
    const gathered = which === "head" ? this.#headChecks : this.#baseChecks;
    return {
      ...object(side),
      target: {
        ...target,
        statusCheckRollup: {
          ...rollup,
          contexts: { ...last, nodes: gathered.nodes },
        },
      },
    };
  }

  #headFailedCheck(): boolean {
    if (this.#headChecked) return this.#headFailed;
    this.#headChecked = true;
    const readiness = readReadiness(this.#combined(), this.#policy);
    this.#headFailed =
      readiness.checks?.some(({ status }) => status === "failed") ?? false;
    return this.#headFailed;
  }

  /** The next page to ask for, or undefined once every list is whole. */
  #cursors(
    threads: string | null,
    history: string | null,
    checks: string | null,
    baseChecks: string | null,
  ): Record<string, string | null> {
    return {
      threads,
      history,
      ...(this.#managed ? { checks, baseChecks } : {}),
    };
  }

  nextRequest():
    | {
        readonly phase: PagePhase;
        readonly variables: Record<string, string | null>;
      }
    | undefined {
    if (!this.#first)
      return {
        phase: "first",
        variables: this.#cursors(null, null, null, null),
      };
    if (!this.threads.done || !this.timeline.done)
      return {
        phase: "lists",
        variables: this.#cursors(
          this.threads.done ? null : this.threads.cursor,
          this.timeline.done ? null : this.timeline.cursor,
          null,
          null,
        ),
      };
    if (this.#managed && this.#headPaging)
      return {
        phase: "head-checks",
        variables: this.#cursors(null, null, this.#headChecks.cursor, null),
      };
    if (this.#managed && this.#basePaging) {
      if (!this.#headFailedCheck()) {
        this.#basePaging = false;
        return undefined;
      }
      return {
        phase: "base-checks",
        variables: this.#cursors(null, null, null, this.#baseChecks.cursor),
      };
    }
    return undefined;
  }

  finish<F extends PullPageFound>(
    session: PullReadSession,
    found: F,
  ): ReadOutcome<TargetAnswer> {
    const combined = this.#combined();
    const readiness = this.#managed
      ? readReadiness(combined, this.#policy)
      : undefined;
    const first = this.#firstFound ?? found;
    const facts = pullFacts(
      {
        pull: combined,
        threads: this.threads.nodes,
        timeline: this.timeline.nodes,
      },
      {
        forgeId: session.forgeId,
        repositoryId: session.repository.repositoryId,
        repo: first.repo,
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
              points: reviewPoints(combined, this.threads.nodes),
            },
          }
        : facts,
    );
  }
}
