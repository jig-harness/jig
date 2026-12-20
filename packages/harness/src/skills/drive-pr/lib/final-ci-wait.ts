/**
 * Reuse only the decision to keep waiting for final CI. This gate
 * never supplies a status report or a terminal verdict. A changed/unreadable
 * signal, age bound, or witness-wait bound sends the driver through its live
 * ci-hold + drive-status path again before it can stop or dispatch work.
 */
import {
  checkSignalsUnchanged,
  ghCacheDir,
  ghConditionalGet,
  ghConditionalProbe,
} from "./gh-conditional.ts";
import { waitingChecksMaxAgeMs } from "./status/waiting-cache.ts";
import {
  type Clock,
  systemClock,
} from "../../../../../../plugin/shared/clock.ts";
import { optionalPollPacing, readStatusPolling } from "./status/poll-pacing.ts";
import { readConfig } from "../../../../../../plugin/shared/consumer.ts";
import { currentMs } from "../../../../../../plugin/shared/time.ts";

export interface FinalCiSignals {
  head: string;
  pull: string;
  unchanged: boolean;
  /** When the read STARTED: the age bound counts from the evidence, not from remember(). */
  observedAt: number;
}

export interface FinalCiWaitDeps extends Pick<Clock, "now"> {
  signals(pr: string): Promise<FinalCiSignals | null>;
  deferPoll?: ReturnType<typeof optionalPollPacing>;
}

function baseRepository(value: Record<string, unknown>): string | undefined {
  const base = value.base as
    | { repo?: { full_name?: unknown } }
    | null
    | undefined;
  const full = base?.repo?.full_name;
  return typeof full === "string" && /^[^/{}\s]+\/[^/{}\s]+$/.test(full)
    ? full
    : undefined;
}

function parseJsonObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseOpenPull(
  body: string,
): { headSha: string; value: Record<string, unknown> } | null {
  const value = parseJsonObject(body);
  if (value === null || value.state !== "open" || value.merged === true) {
    return null;
  }
  const head = value.head as { sha?: unknown } | null | undefined;
  const sha = typeof head?.sha === "string" ? head.sha : "";
  return /^[0-9a-f]{40,64}$/.test(sha) ? { headSha: sha, value } : null;
}

async function probeFollowUpUnchanged(
  pr: string,
  headSha: string,
  followRepo: string | undefined,
): Promise<boolean> {
  const followPath = followRepo ?? "{owner}/{repo}";
  const followCtx = followRepo === undefined ? {} : { repository: followRepo };
  // Review/label events can change without changing the pull resource. These
  // are detectors only; the authoritative readers still paginate every page.
  const [checks, comments, reviews, timeline] = await Promise.all([
    checkSignalsUnchanged(headSha, followCtx),
    ghConditionalProbe(
      `repos/${followPath}/issues/${pr}/comments?per_page=100`,
      followCtx,
    ),
    ghConditionalProbe(
      `repos/${followPath}/pulls/${pr}/comments?per_page=100`,
      followCtx,
    ),
    ghConditionalProbe(
      `repos/${followPath}/issues/${pr}/timeline?per_page=100`,
      followCtx,
    ),
  ]);
  return (
    checks &&
    comments.ok &&
    !comments.changed &&
    reviews.ok &&
    !reviews.changed &&
    timeline.ok &&
    !timeline.changed
  );
}

async function signals(
  pr: string,
  repository?: string,
): Promise<FinalCiSignals | null> {
  const observedAt = currentMs();
  const pullRepo = repository ?? "{owner}/{repo}";
  const pullCtx = repository === undefined ? {} : { repository };
  const pull = await ghConditionalGet(`repos/${pullRepo}/pulls/${pr}`, pullCtx);
  if (!pull.ok) return null;
  const open = parseOpenPull(pull.body);
  if (open === null) return null;
  const unchanged = await probeFollowUpUnchanged(
    pr,
    open.headSha,
    repository ?? baseRepository(open.value),
  );
  return {
    head: open.headSha,
    observedAt,
    // Compare to THIS driver's own body, not the shared disk cache's changed
    // flag: another process may have refreshed the ETag since our last read.
    pull: pull.body,
    unchanged,
  };
}

export class FinalCiWait {
  private nextProbeAt = 0;
  private probeIntervalMs = 10_000;
  private witness: { head: string; since: number } | null = null;
  private waiting: {
    signals: FinalCiSignals;
    at: number;
    unwitnessed: boolean;
  } | null = null;

  private readonly pr: string;
  private readonly maxAgeMs: number;
  private readonly deps: FinalCiWaitDeps;
  private readonly witnessUnitMs: number;

  constructor(
    pr: string,
    maxAgeMs = ghCacheDir() === null ? 0 : waitingChecksMaxAgeMs(),
    deps?: FinalCiWaitDeps,
    witnessUnitMs = 10_000,
    repository?: string,
  ) {
    this.pr = pr;
    this.maxAgeMs = maxAgeMs;
    this.deps = deps ?? {
      now: systemClock.now,
      signals: (pullNumber) => signals(pullNumber, repository),
      deferPoll: optionalPollPacing(
        readStatusPolling(readConfig()),
        "drive final CI",
      ),
    };
    this.witnessUnitMs = witnessUnitMs;
  }

  clear(): void {
    this.waiting = null;
    this.nextProbeAt = 0;
    this.probeIntervalMs = 10_000;
  }

  resetWitness(): void {
    this.witness = null;
  }

  /** The legacy setting is a duration in ten-second units, never a poll count. */
  witnessSpent(head: string, limit: number): boolean {
    if (this.witness?.head !== head)
      this.witness = { head, since: this.deps.now() };
    return this.deps.now() >= this.witnessDeadline(limit);
  }

  witnessObservedAt(): number {
    return this.witness?.since ?? this.deps.now();
  }

  witnessDeadline(limit: number): number {
    return limit > 0 && this.witness !== null
      ? this.witness.since + limit * this.witnessUnitMs
      : Infinity;
  }

  /** Prime before live witnesses, so an intervening change cannot be absorbed. */
  async prime(): Promise<FinalCiSignals | null> {
    this.clear();
    return this.maxAgeMs > 0 ? this.deps.signals(this.pr) : null;
  }

  /** Only called from confirmed keep-waiting branches, never a success branch. */
  remember(
    head: string,
    before: FinalCiSignals | null,
    unwitnessed: boolean,
  ): void {
    // Age from when the evidence was read, and refuse to arm a wait that the
    // intervening live evaluation already outlasted.
    this.waiting =
      before !== null &&
      before.head === head &&
      this.deps.now() - before.observedAt < this.maxAgeMs
        ? { signals: before, at: before.observedAt, unwitnessed }
        : null;
  }

  async skip(
    witnessWaits: number,
    witnessLimit: number,
    witnessDeadline = this.witnessDeadline(witnessLimit),
  ): Promise<"witness" | "pending" | null> {
    const previous = this.waiting;
    if (previous === null) return null;
    const deadline = this.evidenceDeadline(previous, witnessDeadline);
    // At the bound, gather live evidence before the driver's give-up branch.
    if (
      this.evidenceExpired(previous.at, deadline) ||
      (previous.unwitnessed && witnessLimit > 0 && witnessWaits >= witnessLimit)
    ) {
      this.clear();
      return null;
    }
    // This is only permission to keep waiting, never evidence for a verdict.
    // Local controls still run every ten seconds in the driver boundary.
    const waiting = previous.unwitnessed ? "witness" : "pending";
    if (this.pollDeferred(deadline)) return waiting;
    const current = await this.deps.signals(this.pr);
    if (
      current === null ||
      this.evidenceExpired(previous.at, deadline) ||
      !current.unchanged ||
      current.head !== previous.signals.head ||
      current.pull !== previous.signals.pull
    ) {
      this.clear();
      return null;
    }
    this.probeIntervalMs = Math.min(60_000, this.probeIntervalMs * 2);
    this.nextProbeAt = current.observedAt + this.probeIntervalMs;
    return waiting;
  }

  private evidenceDeadline(
    previous: { at: number; unwitnessed: boolean },
    witnessDeadline: number,
  ): number {
    return Math.min(
      previous.at + this.maxAgeMs,
      previous.unwitnessed ? witnessDeadline : Infinity,
    );
  }

  private evidenceExpired(observedAt: number, deadline: number): boolean {
    const now = this.deps.now();
    return now < observedAt || now >= deadline;
  }

  private pollDeferred(deadline: number): boolean {
    if (this.deps.now() < this.nextProbeAt) return true;
    if (this.nextProbeAt === 0) return false;
    return (
      this.deps.deferPoll?.(
        this.nextProbeAt - this.probeIntervalMs,
        this.probeIntervalMs,
        deadline,
      ) === true
    );
  }
}
