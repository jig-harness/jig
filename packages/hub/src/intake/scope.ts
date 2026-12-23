// Scope: whether this Hub instance may take in facts about a source, answered
// from the verified source bindings (OP-ID-11) and nothing else.
import { isRefusal } from "../core/source-bindings/refusals.ts";
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import type {
  ModeRecord,
  TrackerBinding,
} from "../core/source-bindings/mode-record.ts";
import { NO_REGISTRY } from "../core/source-bindings/registry-location.ts";
import type { SourceBindings } from "../core/source-bindings/service.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import { refusalCause } from "./defect.ts";

/** Where the answer is written: a registry, or this Hub's own store. Nobody has
 * written one for a source that is outside without a place. */
export type BindingPlace = "registry" | "hub";

export type ScopeAnswer =
  /** This instance holds the source at this authority generation. */
  | {
      readonly kind: "served";
      readonly authorityGeneration: number;
      readonly bindings?: BindingPlace;
      readonly trackerBinding?: TrackerBinding;
    }
  /** A verified answer says it does not. */
  | { readonly kind: "outside"; readonly bindings?: BindingPlace }
  /** The binding could not be verified now, so nothing may be concluded. */
  | { readonly kind: "unavailable"; readonly cause: string };

export interface SourceScope {
  /** A check that `signal` stops answers unavailable at once. */
  check(
    subject: SourceSubject,
    priority?: boolean,
    signal?: AbortSignal,
  ): Promise<ScopeAnswer>;
}

const OUTSIDE_REUSE_MS = 5_000;

const OUTSIDE = { kind: "outside" } as const satisfies ScopeAnswer;

const unavailable = (cause: string) =>
  ({ kind: "unavailable", cause }) as const satisfies ScopeAnswer;

/** What a check that was stopped answers: it proves nothing either way. */
const STOPPED = unavailable(
  "authority-unverified: stopped: the check was stopped",
);

type StoredRecord = Pick<
  ModeRecord,
  "mode" | "pinnedInstanceId" | "authorityGeneration" | "trackerBinding"
>;

/** What one record says of its source. Only a managed binding pinned to this
 * instance serves it. */
const answerOf = (
  record: VerifiedBinding | StoredRecord | undefined,
  instanceId: string,
  bindings: BindingPlace,
): ScopeAnswer =>
  record?.mode === "managed" &&
  "pinnedInstanceId" in record &&
  record.pinnedInstanceId === instanceId
    ? {
        kind: "served",
        authorityGeneration: record.authorityGeneration,
        bindings,
        ...(record.trackerBinding === undefined
          ? {}
          : { trackerBinding: record.trackerBinding }),
      }
    : { kind: "outside", bindings };

export interface BindingScopeOptions {
  readonly registries: readonly Pick<SourceBindings, "covers" | "verify">[];
  readonly instanceId: string;
  readonly priorityRegistries?: BindingScopeOptions["registries"];
  /** Keep a verified answer for `forMs` instead of asking the registry at every
   * check. A source that moved away can be served that much longer. */
  readonly reuse?: { readonly forMs: number; readonly nowMs: () => number };
  /** Told what a registry says of a source. Nothing rests on an answer that
   * this could not record. */
  readonly onVerified?: (binding: VerifiedBinding) => Promise<boolean>;
}

/** Only a managed binding pinned to this instance serves a source. A source
 * that no registry covers, or whose owner keeps none, is outside; one that several registries cover, or
 * whose verification fails, stays unknown. */
async function verify(
  {
    registries,
    instanceId,
    priorityRegistries,
    onVerified,
  }: BindingScopeOptions,
  subject: SourceSubject,
  priority: boolean,
  signal?: AbortSignal,
): Promise<ScopeAnswer> {
  const readers =
    priority && priorityRegistries ? priorityRegistries : registries;
  const [registry, ...others] = readers.filter((candidate) =>
    candidate.covers(subject),
  );
  if (registry === undefined) return OUTSIDE;
  if (others.length > 0) return unavailable("several-registries");
  const binding = await registry.verify(subject, signal);
  if (isRefusal(binding))
    return binding.reason.startsWith(NO_REGISTRY)
      ? OUTSIDE
      : unavailable(refusalCause(binding.code, binding.reason));
  // A stopped check writes nothing.
  if (signal?.aborted) return STOPPED;
  if (onVerified && !(await onVerified(binding)))
    return unavailable("answer-not-recorded");
  return answerOf(binding, instanceId, "registry");
}

/** What the Hub's own store says of a source: undefined when a registry has to
 * say it, because the operator named one or the store knows no such owner. */
export type StoredScope = (subject: SourceSubject) =>
  | {
      readonly confirmed: boolean;
      readonly inRegistry?: boolean;
      readonly otherHub?: string;
      readonly record: StoredRecord | undefined;
    }
  | undefined;

/** Why a source waits after a restore: another Hub may serve its owner. */
export const UNCONFIRMED = "restore-unconfirmed";
/** Why a source waits whose owner moved its bindings into a registry that the
 * configuration no longer names. The store never answers in its place. */
export const REGISTRY_REQUIRED = "registry-required";
/** Why a source waits in which another Hub was seen at work. */
export const ANOTHER_HUB = "another-hub";

/** Each source has one place that says who serves it: the store when it answers,
 * and `registry` for every other source. */
export function createStoreScope({
  stored,
  registry,
  instanceId,
}: {
  readonly stored: StoredScope;
  readonly registry: SourceScope;
  readonly instanceId: string;
}): SourceScope {
  return {
    async check(subject, priority, signal) {
      const own = stored(subject);
      if (!own) return await registry.check(subject, priority, signal);
      if (own.inRegistry) return unavailable(REGISTRY_REQUIRED);
      if (!own.confirmed) return unavailable(UNCONFIRMED);
      if (own.otherHub) return unavailable(ANOTHER_HUB);
      return answerOf(own.record, instanceId, "hub");
    },
  };
}

interface KeptAnswer {
  readonly answer: ScopeAnswer;
  readonly askedAtMs: number;
  readonly seq: number;
}

/** A refusal or withdrawal, and the last pass that had started when it came:
 * none of those passes may serve the source afterwards. */
interface EndedAuthority {
  readonly seq: number;
  readonly answer: ScopeAnswer;
}

interface Asking {
  readonly seq: number;
  readonly done: Promise<ScopeAnswer>;
  readonly stop: AbortController;
  waiting: number;
}

/** A pass that proved nothing either way: GitHub was slow or away, or the pass
 * was stopped. It keeps an answer that is still valid and ends none. */
const OUTAGES = [
  "authority-unverified: deadline-passed:",
  "authority-unverified: registry-unavailable:",
  "authority-unverified: stopped:",
];

const isOutage = (answer: ScopeAnswer): boolean =>
  answer.kind === "unavailable" &&
  OUTAGES.some((prefix) => answer.cause.startsWith(prefix));

const isValidAt = (
  entry: KeptAnswer | undefined,
  atMs: number,
  forMs: number,
): entry is KeptAnswer => {
  if (entry === undefined) return false;
  const age = atMs - entry.askedAtMs;
  return (
    age >= 0 &&
    age < (entry.answer.kind === "outside" ? OUTSIDE_REUSE_MS : forMs)
  );
};

function supersedesKept(
  answer: Extract<ScopeAnswer, { kind: "served" }>,
  seq: number,
  current: KeptAnswer | undefined,
): boolean {
  if (current === undefined) return true;
  if (current.answer.kind !== "served") return seq >= current.seq;
  if (answer.authorityGeneration > current.answer.authorityGeneration)
    return true;
  return (
    answer.authorityGeneration === current.answer.authorityGeneration &&
    seq >= current.seq
  );
}

/** `done`, or `STOPPED` as soon as `signal` aborts. */
function until(
  done: Promise<ScopeAnswer>,
  signal: AbortSignal,
): Promise<ScopeAnswer> {
  if (signal.aborted) return Promise.resolve(STOPPED);
  const stopped = Promise.withResolvers<ScopeAnswer>();
  const onAbort = () => stopped.resolve(STOPPED);
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([done, stopped.promise]).finally(() =>
    signal.removeEventListener("abort", onAbort),
  );
}

/** The scope the given registries prove. */
export function createBindingScope(options: BindingScopeOptions): SourceScope {
  const { reuse } = options;
  if (!reuse)
    return {
      check: (subject, priority = false, signal) =>
        verify(options, subject, priority, signal),
    };
  const { forMs, nowMs } = reuse;
  let nextSeq = 0;
  const kept = new Map<string, KeptAnswer>();
  /** Ordering barrier for real refusals and withdrawals, so a pass that had
   * started before one came cannot restore `served` authority after it. */
  const ended = new Map<string, EndedAuthority>();
  const asking = new Map<string, Asking>();

  function prune(atMs: number): void {
    // Webhooks can name any number of sources, so answers past their time go.
    for (const [old, entry] of kept)
      if (!isValidAt(entry, atMs, forMs)) kept.delete(old);
    // A barrier is needed while a pass it bars still runs.
    for (const [old, entry] of ended)
      if (
        ![false, true].some(
          (lane) =>
            (asking.get(`${old} ${lane}`)?.seq ?? Infinity) <= entry.seq,
        )
      )
        ended.delete(old);
  }

  function endAuthority(key: string, answer: ScopeAnswer): ScopeAnswer {
    ended.set(key, { seq: nextSeq, answer });
    return answer;
  }

  function settleServed(
    key: string,
    answer: Extract<ScopeAnswer, { kind: "served" }>,
    startedAtMs: number,
    seq: number,
    finishedAtMs: number,
    current: KeptAnswer | undefined,
  ): ScopeAnswer {
    const barrier = ended.get(key);
    if (barrier !== undefined && seq <= barrier.seq) return barrier.answer;
    const elapsed = finishedAtMs - startedAtMs;
    if (elapsed < 0 || elapsed >= forMs)
      return current?.answer.kind === "served"
        ? current.answer
        : unavailable(
            "authority-unverified: deadline-passed: verification outlasted binding validity",
          );
    if (
      current?.answer.kind === "served" &&
      current.answer.authorityGeneration > answer.authorityGeneration
    )
      return current.answer;
    if (supersedesKept(answer, seq, current))
      kept.set(key, { answer, askedAtMs: startedAtMs, seq });
    return answer;
  }

  /** What one finished pass means, decided once for everyone who waited on it. */
  function settle(
    key: string,
    answer: ScopeAnswer,
    startedAtMs: number,
    seq: number,
  ): ScopeAnswer {
    const finishedAtMs = nowMs();
    prune(finishedAtMs);
    const current = kept.get(key);
    if (isOutage(answer))
      return current?.answer.kind === "served" ? current.answer : answer;
    if (answer.kind === "served")
      return settleServed(key, answer, startedAtMs, seq, finishedAtMs, current);
    kept.delete(key);
    const elapsed = finishedAtMs - startedAtMs;
    if (
      answer.kind === "outside" &&
      (current === undefined || seq >= current.seq) &&
      elapsed >= 0 &&
      elapsed < OUTSIDE_REUSE_MS
    )
      kept.set(key, { answer, askedAtMs: startedAtMs, seq });
    return endAuthority(key, answer);
  }

  /** A priority check can proceed while a background check waits on its budget.
   * The pass stops once everyone who waited on it has been stopped, and a
   * stopped pass is never joined: the next check starts a new one. */
  function ask(
    key: string,
    subject: SourceSubject,
    priority: boolean,
    startedAtMs: number,
  ): Asking {
    const lane = `${key} ${priority}`;
    const running = asking.get(lane);
    if (running !== undefined && !running.stop.signal.aborted) return running;
    nextSeq += 1;
    const seq = nextSeq;
    const stop = new AbortController();
    const done = verify(options, subject, priority, stop.signal)
      .then((answer) => settle(key, answer, startedAtMs, seq))
      .finally(() => {
        // A stopped pass that settles late leaves its replacement in place.
        if (asking.get(lane) === started) asking.delete(lane);
        prune(nowMs());
      });
    const started: Asking = { seq, done, stop, waiting: 0 };
    asking.set(lane, started);
    return started;
  }

  async function wait(pass: Asking, signal?: AbortSignal) {
    pass.waiting += 1;
    const answer = await (signal
      ? until(pass.done, signal)
      : pass.done
    ).finally(() => (pass.waiting -= 1));
    // Nobody waits for it any more, and its end is settled as an outage.
    if (answer === STOPPED && pass.waiting === 0) pass.stop.abort();
    return answer;
  }

  return {
    async check(subject, priority = false, signal) {
      if (signal?.aborted) return STOPPED;
      const key = subjectKey(subject);
      const askedAtMs = nowMs();
      const last = kept.get(key);
      if (isValidAt(last, askedAtMs, forMs)) return last.answer;
      return await wait(ask(key, subject, priority, askedAtMs), signal);
    },
  };
}
