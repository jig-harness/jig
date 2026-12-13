/** Reuse only a bounded waiting observation; terminal claims always gather anew. */
import {
  checkSignalsUnchanged,
  ghCacheDir,
  ghConditionalGet,
  ghConditionalProbe,
} from "../gh-conditional.ts";
import type { EvaluateContext, StatusReport } from "./evaluate.ts";
import { type Clock, systemClock } from "../../../../../shared/clock.ts";
import type { ChangeKind } from "../../../../../hub/core/change-kinds.ts";

export function waitingChecksMaxAgeMs(
  raw = process.env.AWAIT_ROUND_CHECKS_MAX_AGE ?? "300",
): number {
  if (!/^\d+$/.test(raw) || Number(raw) > 86400) {
    throw new Error(
      `AWAIT_ROUND_CHECKS_MAX_AGE must be a whole number of seconds, at most 86400 (got '${raw}')`,
    );
  }
  return Number(raw) * 1000;
}

interface Signals {
  head: string;
  pullBody: string;
  unchanged: boolean;
}

type WaitingContext = Pick<
  EvaluateContext,
  "pr" | "owner" | "repo" | "localHead" | "helperTimeoutSec"
>;

/**
 * What a wake from the hub's change feed (`hub-wait.ts`) lets the next
 * waiting read skip: the kept pull document, and the kinds that moved since
 * it was read. A kind that did not move is not read again.
 */
export interface KeptSignals {
  head: string;
  pullBody: string;
  moved: ReadonlySet<ChangeKind>;
}

/** The injectable reader lets tests drive changes without sharing real cache state. */
export interface WaitingCacheDependencies extends Pick<Clock, "now"> {
  enabled(): boolean;
  signals(ctx: WaitingContext, kept?: KeptSignals): Promise<Signals | null>;
}

/** The detectors, one per group of kinds. */
export interface SignalReads {
  /** The open pull document and its head; null when it is not one. */
  pull(ctx: WaitingContext): Promise<{ head: string; pullBody: string } | null>;
  /** Whether the issue comments are unchanged. */
  comments(ctx: WaitingContext): Promise<boolean>;
  /** Whether the check runs and statuses on `head` are unchanged. */
  checks(head: string, ctx?: WaitingContext): Promise<boolean>;
}

function waitingRepository(ctx: WaitingContext): string {
  return `${ctx.owner}/${ctx.repo}`;
}

async function readPull(
  ctx: WaitingContext,
): Promise<{ head: string; pullBody: string } | null> {
  const repository = waitingRepository(ctx);
  const pull = await ghConditionalGet(`repos/${repository}/pulls/${ctx.pr}`, {
    timeoutSec: ctx.helperTimeoutSec,
    caller: "evaluate-waiting",
    repository,
  });
  if (!pull.ok) return null;
  let doc: {
    state?: unknown;
    merged?: unknown;
    head?: { sha?: unknown } | null;
  };
  try {
    const parsed: unknown = JSON.parse(pull.body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    doc = parsed as typeof doc;
  } catch {
    return null;
  }
  const head = doc.head?.sha;
  if (
    doc.state !== "open" ||
    doc.merged === true ||
    typeof head !== "string" ||
    !/^[0-9a-f]{40,64}$/.test(head)
  )
    return null;
  return { head, pullBody: pull.body };
}

const ghSignalReads: SignalReads = {
  pull: readPull,
  async comments(ctx) {
    const repository = waitingRepository(ctx);
    const comments = await ghConditionalProbe(
      `repos/${repository}/issues/${ctx.pr}/comments?per_page=100`,
      {
        timeoutSec: ctx.helperTimeoutSec,
        caller: "evaluate-waiting",
        repository,
      },
    );
    return comments.ok && !comments.changed;
  },
  checks(head, ctx) {
    return ctx === undefined
      ? checkSignalsUnchanged(head)
      : checkSignalsUnchanged(head, {
          timeoutSec: ctx.helperTimeoutSec,
          caller: "evaluate-waiting",
          repository: waitingRepository(ctx),
        });
  },
};

/** The pull document's kinds: a push, the state and the labels. */
const PULL_KINDS: readonly ChangeKind[] = ["head", "state", "labels"];

/**
 * Read the detectors. After a wake from the feed (`kept`), only the groups
 * whose kinds moved are read; the others stand as the feed says. A moved
 * review has no detector, so it reads every group and never reuses. When
 * the feed woke the read and the pull document was not read again, reuse
 * rests on the comments and checks probes and the local head alone; that
 * is safe because a reused observation is only ever a wait, never a final
 * verdict.
 */
export async function readSignals(
  ctx: WaitingContext,
  kept?: KeptSignals,
  reads: SignalReads = ghSignalReads,
): Promise<Signals | null> {
  const reviews = kept?.moved.has("reviews") === true;
  const wants = (kinds: readonly ChangeKind[]) =>
    kept === undefined || reviews || kinds.some((kind) => kept.moved.has(kind));
  const pull =
    kept === undefined || wants(PULL_KINDS)
      ? await reads.pull(ctx)
      : { head: kept.head, pullBody: kept.pullBody };
  if (pull === null) return null;
  // Prime BEFORE the authoritative evaluation. A sticky edit can release a
  // stranded in-progress reviewer even when its check-run has not changed.
  const [comments, checks] = await Promise.all([
    wants(["comments"]) ? reads.comments(ctx) : Promise.resolve(true),
    wants(["checks"]) ? reads.checks(pull.head, ctx) : Promise.resolve(true),
  ]);
  return { ...pull, unchanged: !reviews && comments && checks };
}

/** Per invocation, never persisted: another process cannot advance this baseline. */
export class WaitingEvaluationCache {
  private waiting: {
    report: StatusReport;
    at: number;
    pullBody: string;
    localHead: string;
    identity: string;
  } | null = null;
  /** The kinds the feed said moved before the next evaluation; null when it did not wake it. */
  private moved: ReadonlySet<ChangeKind> | null = null;

  private readonly maxAgeMs: number;
  private readonly deps: WaitingCacheDependencies;

  constructor(
    maxAgeMs: number,
    deps: WaitingCacheDependencies = {
      enabled: () => ghCacheDir() !== null,
      now: systemClock.now,
      signals: readSignals,
    },
  ) {
    this.maxAgeMs = maxAgeMs;
    this.deps = deps;
  }

  /** Drop the kept report: an evaluation the hub's copy served replaced it, so the next one reads afresh. */
  forget(): void {
    this.waiting = null;
  }

  /** The next evaluation follows a wake from the change feed that named `moved`; null for one the feed did not ask for. */
  wokenBy(moved: readonly ChangeKind[] | null): void {
    this.moved = moved === null ? null : new Set(moved);
  }

  /** What the wake before this read lets it skip, once: the kept observation of the same pull request and the kinds that moved. */
  private takeKept(identity: string): KeptSignals | undefined {
    const moved = this.moved;
    this.moved = null;
    const previous = this.waiting;
    if (moved === null || previous?.identity !== identity) return undefined;
    return {
      head: previous.report.apiHead,
      pullBody: previous.pullBody,
      moved,
    };
  }

  async evaluate(
    ctx: WaitingContext,
    report: StatusReport,
    authoritative: () => Promise<number>,
  ): Promise<number> {
    const identity = JSON.stringify([ctx.owner, ctx.repo, ctx.pr]);
    const kept = this.takeKept(identity);
    if (this.maxAgeMs === 0 || !this.deps.enabled()) {
      this.waiting = null;
      return authoritative();
    }
    // Age counts from when the evidence was gathered, not from when it is stored.
    const observedAt = this.deps.now();
    const previous = this.waiting;
    const signals = await this.deps.signals(ctx, kept);
    if (
      previous &&
      signals?.unchanged &&
      previous.identity === identity &&
      previous.report.apiHead === signals.head &&
      previous.pullBody === signals.pullBody &&
      previous.localHead === ctx.localHead &&
      this.deps.now() >= previous.at &&
      this.deps.now() - previous.at < this.maxAgeMs
    ) {
      Object.assign(report, structuredClone(previous.report));
      return 4;
    }
    this.waiting = null;
    const code = await authoritative();
    // Completed reviewers can await a sticky/backlog publication. Their
    // eventual result depends on work enumeration, so gather those afresh.
    if (
      code === 4 &&
      report.state === "AWAITING_REVIEWER" &&
      report.reviewerStatus !== "completed" &&
      signals !== null &&
      signals.head === report.apiHead &&
      this.deps.now() - observedAt < this.maxAgeMs
    ) {
      this.waiting = {
        report: structuredClone(report),
        at: observedAt,
        pullBody: signals.pullBody,
        localHead: ctx.localHead,
        identity,
      };
    }
    return code;
  }
}
