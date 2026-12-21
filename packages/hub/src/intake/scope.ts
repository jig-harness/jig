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
  check(subject: SourceSubject, priority?: boolean): Promise<ScopeAnswer>;
}

const OUTSIDE_REUSE_MS = 5_000;

const OUTSIDE = { kind: "outside" } as const satisfies ScopeAnswer;

const unavailable = (cause: string) =>
  ({ kind: "unavailable", cause }) as const satisfies ScopeAnswer;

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
): Promise<ScopeAnswer> {
  const readers =
    priority && priorityRegistries ? priorityRegistries : registries;
  const [registry, ...others] = readers.filter((candidate) =>
    candidate.covers(subject),
  );
  if (registry === undefined) return OUTSIDE;
  if (others.length > 0) return unavailable("several-registries");
  const binding = await registry.verify(subject);
  if (isRefusal(binding))
    return binding.reason.startsWith(NO_REGISTRY)
      ? OUTSIDE
      : unavailable(refusalCause(binding.code, binding.reason));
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
    async check(subject, priority) {
      const own = stored(subject);
      if (!own) return await registry.check(subject, priority);
      if (own.inRegistry) return unavailable(REGISTRY_REQUIRED);
      if (!own.confirmed) return unavailable(UNCONFIRMED);
      if (own.otherHub) return unavailable(ANOTHER_HUB);
      return answerOf(own.record, instanceId, "hub");
    },
  };
}

/** The scope the given registries prove. */
export function createBindingScope(options: BindingScopeOptions): SourceScope {
  const { reuse } = options;
  if (!reuse)
    return {
      check: (subject, priority = false) => verify(options, subject, priority),
    };
  const { forMs, nowMs } = reuse;
  const kept = new Map<
    string,
    { readonly answer: ScopeAnswer; readonly askedAtMs: number }
  >();
  const asking = new Map<string, Promise<ScopeAnswer>>();

  /** A priority check can proceed while a background check waits on its budget. */
  function ask(
    key: string,
    subject: SourceSubject,
    priority: boolean,
  ): Promise<ScopeAnswer> {
    const lane = `${key} ${priority}`;
    const running = asking.get(lane);
    if (running !== undefined) return running;
    const started = verify(options, subject, priority).finally(() =>
      asking.delete(lane),
    );
    asking.set(lane, started);
    return started;
  }

  return {
    async check(subject, priority = false) {
      const key = subjectKey(subject);
      const askedAtMs = nowMs();
      const last = kept.get(key);
      const age = last ? askedAtMs - last.askedAtMs : -1;
      if (
        last &&
        age >= 0 &&
        age < (last.answer.kind === "outside" ? OUTSIDE_REUSE_MS : forMs)
      )
        return last.answer;
      const answer = await ask(key, subject, priority);
      // Webhooks can name any number of sources, so answers past their time go.
      for (const [old, entry] of kept)
        if (askedAtMs - entry.askedAtMs >= forMs) kept.delete(old);
      // An outage proves nothing, so the next check asks again.
      if (
        answer.kind !== "unavailable" &&
        askedAtMs >= (kept.get(key)?.askedAtMs ?? 0)
      )
        kept.set(key, { answer, askedAtMs });
      return answer;
    },
  };
}
