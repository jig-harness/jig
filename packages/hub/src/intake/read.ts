// Scope: one read of one source item or page (OP-SRC-03, OP-SRC-04). Every
// page is its own governed call: breaker, budget and deadline decide before
// anything is sent, and the transport that sends it is injected.
import {
  type CallRequest,
  type GovernedDependencies,
  governedCall,
  type SendResult,
} from "../core/governed-call.ts";
import { bounded } from "../core/bounded-wait.ts";
import { type Deadline, startDeadline } from "../core/clock.ts";
import { type Outcome, failed, ok } from "../core/outcome.ts";
import type { TrackerBinding } from "../core/source-bindings/mode-record.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import {
  type ClosingPull,
  type CoverageGapReason,
  type EpicWorkEvidence,
  type InventoryScope,
  type LinkAssertion,
  type SourceCoverage,
  type SourceTarget,
  type TrustedRead,
  type PriorityGap,
  type TrustedReadCommit,
  UNSENT_READ_REASONS,
} from "../storage/source-model.ts";
import { faultKind } from "./defect.ts";
import type { SourceScope } from "./scope.ts";

/** One page of a source whose API is GraphQL. */
export interface PageRequest {
  /** The query's operation name. */
  readonly operation: string;
  readonly query: string;
  readonly variables: Readonly<Record<string, unknown>>;
}

/** One page of a source whose API is REST: a read of a path under the one
 * address its transport was built with. */
export interface RestPage {
  /** A name for the read, as a query has one. */
  readonly operation: string;
  /** From the slash on, encoded, without a query. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
}

/** What the Hub adds to a page it asks for. */
export interface PageCall {
  readonly destination: string;
  readonly deadline: Deadline;
  readonly budgetKey?: string | undefined;
  readonly priority?: boolean | undefined;
  /** A failure speaks for this page only: it opens no circuit breaker. */
  readonly isolated?: boolean | undefined;
  /** A refusal for a spent quota that names no end holds nothing else back. */
  readonly isolateQuota?: boolean | undefined;
  /** Send at most one attempt without repeating on outage. */
  readonly singleAttempt?: boolean | undefined;
  /** A transport that tracks sends first reports null, then timestamps each send. */
  readonly onSend?: ((atMs: number | null) => void) | undefined;
}

/** One GraphQL request. The transport adds the credential and the HTTP layer. */
export interface SourceRequest extends PageRequest, PageCall {}

/** The decoded answer, as the source sent it. */
export interface SourceAnswer {
  readonly data?: unknown;
  readonly errors?: unknown;
}

/** An answer, with the authority generation the source was verified at. */
export interface SourcePage extends SourceAnswer {
  readonly authorityGeneration: number;
  /** What the source's binding says of a tracker namespace at that generation. */
  readonly trackerBinding?: TrackerBinding;
}

/** Sends one request and classifies what came back. Errors about an item leave
 * an answer a success, and the reader decides what they mean. A failure of the
 * whole request is the transport's to name, even where the source sends it as
 * an error in an HTTP success: a spent rate limit is `quota-wait`, and an
 * unavailable service a `remote-failure`. Give a spent quota its `resetAtMs`
 * when the source states it. */
export type SourceTransport<Page = PageRequest> = (
  request: Page & PageCall,
) => Promise<SendResult<SourceAnswer>>;

/** What a reader needs to ask one source. */
export interface GovernedSource<Page = PageRequest> {
  readonly governed: GovernedDependencies;
  /** The breaker and budget key registered for this source. */
  readonly key: string;
  readonly transport: SourceTransport<Page>;
  readonly scope: SourceScope;
  /** A new durable identity for one attempt. */
  readonly requestId: () => string;
  /** Shared reset time from a provider's quota refusal. */
  readonly quotaResetAtMs?: () => number | undefined;
  /** The budget units one page costs. */
  readonly pageCost?: number;
  readonly budgetKey?: string | undefined;
  readonly priority?: boolean | undefined;
  /** What `PageCall` says of it, for every page of a read. */
  readonly isolated?: boolean;
  readonly timeoutMs?: number;
  readonly backgroundBudgetKey?: string | undefined;
  readonly additionalSubjects?: readonly SourceSubject[];
}

/** Why a read gave no facts, and when it may be tried again, if known. */
export interface ReadHold {
  readonly holdUntilAtMs: number | null;
  /** What broke, for the supervisor, when the reason alone does not say it. */
  readonly cause?: string;
  /** A moved comparison has a published readiness that may need withdrawing. */
  readonly retireReadiness?: true;
  /** Whether a request actually left the Hub. Absent means it did; false is a
   * refusal before sending, such as a spent budget. */
  readonly sent?: boolean;
  /** True when the source refused the credential itself (e.g. HTTP 401). */
  readonly credentialRefused?: true;
}

/** Whether a failed read actually sent its request. */
export function readSent(failure: {
  readonly code: CoverageGapReason;
  readonly sent?: boolean;
}): boolean {
  return failure.sent ?? !UNSENT_READ_REASONS.has(failure.code);
}
export type ReadOutcome<Value> = Outcome<Value, CoverageGapReason, ReadHold> & {
  /** Full pull reads report their last send, or null if refused before sending.
   * An ordinary pull read reports false. */
  readonly readinessRequestAtMs?: number | null | false;
};

/** Attach the latest send, which may have come from the shared batch page. */
export function withPullSendEvidence<T>(
  answer: ReadOutcome<T>,
  lastSentAtMs: number | null,
  managed: boolean,
): ReadOutcome<T> {
  const readinessRequestAtMs = managed ? lastSentAtMs : false;
  return answer.ok
    ? { ...answer, readinessRequestAtMs }
    : {
        ...answer,
        readinessRequestAtMs,
        failure: { ...answer.failure, sent: lastSentAtMs !== null },
      };
}

/** What a trusted read of one target found. */
export type TargetAnswer =
  | {
      readonly kind: "found";
      readonly sourceUpdatedAtMs: number;
      readonly coverage: SourceCoverage;
      readonly reads: readonly TrustedRead[];
      readonly links: readonly LinkAssertion[];
      readonly pullReadiness?: NonNullable<TrustedReadCommit["pullReadiness"]>;
      readonly reviewThreads?: Exclude<
        TrustedReadCommit["reviewThreads"],
        undefined
      >;
      readonly reviewThreadsShown?: NonNullable<
        TrustedReadCommit["reviewThreadsShown"]
      >;
      readonly epicWork?: EpicWorkEvidence;
      readonly issueType?: string | null;
      readonly issueTypeUnread?: true;
      readonly priorityGap?: PriorityGap | null;
      readonly closingUnread?: true;
      readonly closedBy?: readonly ClosingPull[] | null;
      readonly closedByShown?: readonly ClosingPull[];
      readonly repoHoldLabels?: {
        readonly repositoryId: string;
        readonly holdLabels: readonly string[] | null;
        readonly observedAtMs: number;
      };
    }
  /** The answer shows the enclosing repository or team, and not the item. */
  | { readonly kind: "absent"; readonly authorityGeneration: number };

export interface InventoryAnswer {
  readonly authorityGeneration: number;
  /** The source's own IDs, in the form the storage calls `presentIds`. */
  readonly presentIds: readonly string[];
  /** The cursor of the next page, or null after the last one. */
  readonly next: string | null;
}

/** A trusted reader of some sources. */
export interface SourceReader {
  /** Whether a due read of the target may use what background reads leave: a
   * repair of this Hub's own work may wait for it, or a delivery named it. */
  isManaged?(target: SourceTarget): boolean;
  /** The source that holds a partition's items, or a tracker namespace's
   * issues. Undefined when this reader does not read it. */
  subjectOf(
    partition: string,
    namespace: string | null,
  ): SourceSubject | undefined;
  read(
    target: SourceTarget,
    signal?: AbortSignal,
    priority?: "pickup" | "offer" | "repair" | "poll",
  ): Promise<ReadOutcome<TargetAnswer>>;
  /** One page of every item in a scope, from `cursor`. */
  list(
    partition: string,
    scope: InventoryScope,
    cursor: string | null,
    signal?: AbortSignal,
    openOnly?: boolean,
  ): Promise<ReadOutcome<InventoryAnswer>>;
}

const READ_TIMEOUT_MS = 10_000;

export function unread(
  reason: CoverageGapReason,
  holdUntilAtMs: number | null = null,
  cause?: string,
  sent?: boolean,
  credentialRefused?: true,
): { ok: false; failure: { code: CoverageGapReason } & ReadHold } {
  return failed(reason, {
    holdUntilAtMs,
    ...(cause === undefined ? {} : { cause }),
    ...(sent === undefined ? {} : { sent }),
    ...(credentialRefused === undefined ? {} : { credentialRefused }),
  });
}

/** Per-page controls for isolation, retries, and timeout handling. */
export interface PageOptions {
  readonly isolated?: boolean | undefined;
  readonly singleAttempt?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  /** Treat a page-level timeout (while the outer call is still live) as an
   * exhausted unreachable failure that opens the circuit breaker. */
  readonly timeoutOpensBreaker?: boolean | undefined;
}

export interface PageReader<Page = PageRequest> {
  /** When the read began: the source's facts are at least this fresh. */
  readonly startedAtMs: number;
  readonly authorityGeneration: number | undefined;
  page(
    request: Page,
    lane?: "background",
    isolated?: boolean | PageOptions,
  ): Promise<ReadOutcome<SourcePage>>;
}

interface ReadOrigin {
  readonly startedAtMs?: number;
  readonly authorityGeneration?: number;
  readonly lastSentAtMs?: number | null;
}

/**
 * Start one read of `subject`. All its pages share one deadline, and the scope
 * is verified before and after each of them: a source that left this Hub, or came back
 * under another authority generation, ends the read. A pull whose first page
 * came in a batch keeps that evidence time and generation for its own reads.
 */
export function startRead<Page = PageRequest>(
  source: GovernedSource<Page>,
  subject: SourceSubject,
  signal: AbortSignal | undefined,
  origin?: ReadOrigin,
): PageReader<Page> & {
  readonly lastSentAtMs: number | null;
  readonly deadline: Deadline;
} {
  const { clock } = source.governed;
  const deadline = startDeadline(clock, {
    allowancesMs: [source.timeoutMs ?? READ_TIMEOUT_MS],
    ...(signal === undefined ? {} : { signal }),
  });
  let generation = origin?.authorityGeneration;
  let lastSentAtMs = origin?.lastSentAtMs ?? null;
  let trackerBinding: TrackerBinding | undefined;
  let additionalGenerations: readonly number[] | undefined;

  /** What an answer says of the binding that it was read under. */
  const provedBy = (authorityGeneration: number) => ({
    authorityGeneration,
    ...(trackerBinding === undefined ? {} : { trackerBinding }),
  });

  /** The generation the source is served at, which no page may change. */
  async function verified(
    priority: boolean | undefined,
  ): Promise<ReadOutcome<number>> {
    let thrown: string | undefined;
    // The registry keeps its own limits, and they can outlast this read, so the
    // check receives the signal that ends its registry reads with the read.
    const checked = await bounded(clock, deadline, async (signal) => {
      try {
        const checked = await source.scope.check(subject, priority, signal);
        if (checked.kind !== "served") return checked;
        const generations: number[] = [];
        for (const other of source.additionalSubjects ?? []) {
          const candidate = await source.scope.check(other, priority, signal);
          if (candidate.kind !== "served") return candidate;
          const prior = additionalGenerations?.[generations.length];
          if (
            candidate.authorityGeneration !==
            (prior ?? candidate.authorityGeneration)
          )
            return { kind: "outside" as const };
          generations.push(candidate.authorityGeneration);
        }
        return { ...checked, generations };
      } catch (error) {
        thrown = faultKind(error);
        throw error;
      }
    });
    if (deadline.aborted()) return unread("cancelled", null, undefined, false);
    if (checked.kind === "threw") return unread("defect", null, thrown, false);
    if (checked.kind !== "done")
      return unread(
        checked.kind === "deadline" ? "deadline-passed" : "cancelled",
        null,
        undefined,
        false,
      );
    const answer = checked.value;
    if (answer.kind === "unavailable")
      return unread("scope-unverified", null, answer.cause, false);
    if (answer.kind === "outside")
      return unread("outside-scope", null, undefined, false);
    generation ??= answer.authorityGeneration;
    additionalGenerations ??= answer.generations;
    trackerBinding ??= answer.trackerBinding;
    return generation === answer.authorityGeneration
      ? ok(generation)
      : unread("outside-scope", null, undefined, false);
  }

  async function sendBounded(
    request: Page,
    callDeadline: Deadline,
    input: {
      readonly destination: string;
      readonly budgetKey: string | undefined;
      readonly priority: boolean | undefined;
      readonly isolated: boolean | undefined;
      readonly isolateQuota: boolean | undefined;
      readonly singleAttempt: boolean | undefined;
      readonly timeoutMs: number;
      readonly opensBreaker: boolean;
      readonly onSend: (atMs: number | null) => void;
      readonly onThrow: (error: unknown) => void;
    },
  ): Promise<SendResult<SourceAnswer>> {
    const reserveMs = input.opensBreaker ? 1_000 : 0;
    const limitMs = Math.min(
      input.timeoutMs,
      Math.max(1, callDeadline.remainingMs() - reserveMs),
    );
    const pageDeadline = startDeadline(clock, {
      allowancesMs: [limitMs],
      ...(callDeadline.signal === undefined
        ? {}
        : { signal: callDeadline.signal }),
    });
    let caught: { readonly error: unknown } | undefined;
    const attempt = await bounded(clock, pageDeadline, async (innerSignal) => {
      try {
        return await source.transport({
          ...request,
          destination: input.destination,
          budgetKey: input.budgetKey,
          priority: input.priority,
          isolated: input.isolated,
          ...(input.isolateQuota === undefined
            ? {}
            : { isolateQuota: input.isolateQuota }),
          ...(input.singleAttempt === undefined
            ? {}
            : { singleAttempt: input.singleAttempt }),
          deadline: {
            remainingMs: () =>
              innerSignal.aborted ? 0 : pageDeadline.remainingMs(),
            expired: () => innerSignal.aborted || pageDeadline.expired(),
            aborted: () => innerSignal.aborted,
            signal: innerSignal,
          },
          onSend: input.onSend,
        });
      } catch (error) {
        input.onThrow(error);
        caught = { error };
        throw error;
      }
    });
    if (caught !== undefined) throw caught.error;
    if (attempt.kind === "cancelled")
      return { kind: "refused", code: "cancelled" };
    const timedOut =
      !callDeadline.aborted() &&
      !callDeadline.expired() &&
      (attempt.kind === "deadline" ||
        (attempt.kind === "done" &&
          attempt.value.kind === "refused" &&
          attempt.value.code === "cancelled" &&
          pageDeadline.expired()));
    if (timedOut)
      return {
        kind: "remote-failure",
        cause: "unreachable",
        exhausted: input.opensBreaker,
      };
    if (attempt.kind !== "done") return { kind: "refused", code: "cancelled" };
    return attempt.value;
  }

  async function sendPage(
    request: Page,
    budgetKey: string | undefined,
    priority: boolean | undefined,
    pageOptions: PageOptions,
  ) {
    const { isolated, singleAttempt, timeoutMs, timeoutOpensBreaker } =
      pageOptions;
    let thrown: string | undefined;
    let sentAtMs: number | null = null;
    const onSend = (atMs: number | null) => {
      sentAtMs = atMs;
    };
    const onThrow = (error: unknown) => {
      thrown = faultKind(error);
    };
    const call: CallRequest<SourceAnswer> = {
      key: source.key,
      budgetKey,
      cost: source.pageCost ?? 1,
      deadline,
      requestId: source.requestId(),
      async send({ destination, deadline: callDeadline }) {
        // A transport without its own clock evidence starts here.
        sentAtMs = clock.wallMs();
        if (timeoutMs !== undefined)
          return await sendBounded(request, callDeadline, {
            destination,
            budgetKey,
            priority,
            isolated,
            isolateQuota: source.isolated,
            singleAttempt,
            timeoutMs,
            opensBreaker: timeoutOpensBreaker === true && !isolated,
            onSend,
            onThrow,
          });
        try {
          return await source.transport({
            ...request,
            destination,
            budgetKey,
            priority,
            isolated,
            ...(source.isolated === undefined
              ? {}
              : { isolateQuota: source.isolated }),
            ...(singleAttempt === undefined ? {} : { singleAttempt }),
            deadline: callDeadline,
            onSend,
          });
        } catch (error) {
          // The governed call answers only that something was thrown.
          onThrow(error);
          throw error;
        }
      },
    };
    const outcome = await governedCall(source.governed, call);
    if (sentAtMs !== null && (outcome.ok || outcome.failure.requests > 0))
      lastSentAtMs = Math.max(lastSentAtMs ?? sentAtMs, sentAtMs);
    return { outcome, thrown, sentAtMs };
  }

  async function finishPage(
    served: number,
    priority: boolean | undefined,
    { outcome, thrown, sentAtMs }: Awaited<ReturnType<typeof sendPage>>,
  ): Promise<ReadOutcome<SourcePage>> {
    if (outcome.ok) {
      // Keep the answer only if the source is still served at the same
      // authority generation now that it has arrived, on any page.
      const still = await verified(priority);
      if (!still.ok)
        return { ...still, failure: { ...still.failure, sent: true } };
      if (deadline.aborted()) return unread("cancelled", null, undefined, true);
      if (deadline.expired())
        return unread("deadline-passed", null, undefined, true);
      return ok({ ...outcome.value, ...provedBy(served) });
    }
    const { code, held, waitMs, requests, credentialRefused } = outcome.failure;
    return unread(
      held ? "breaker-open" : code,
      waitMs === null ? null : clock.wallMs() + waitMs,
      thrown,
      sentAtMs !== null && requests === 1,
      credentialRefused,
    );
  }

  return {
    startedAtMs: origin?.startedAtMs ?? clock.wallMs(),
    deadline,
    get lastSentAtMs() {
      return lastSentAtMs;
    },
    get authorityGeneration() {
      return generation;
    },
    async page(request, lane, isolated) {
      const isBackground = lane === "background";
      const priority = isBackground ? false : source.priority;
      const budgetKey = isBackground
        ? source.backgroundBudgetKey
        : source.budgetKey;
      const served = await verified(priority);
      if (!served.ok) return served;
      const reset = source.quotaResetAtMs?.();
      if (reset !== undefined)
        return unread("quota-wait", reset, undefined, false);
      const pageOptions: PageOptions =
        typeof isolated === "object"
          ? { ...isolated, isolated: isolated.isolated ?? source.isolated }
          : { isolated: isolated ?? source.isolated };
      const sent = await sendPage(request, budgetKey, priority, pageOptions);
      return await finishPage(served.value, priority, sent);
    },
  };
}
