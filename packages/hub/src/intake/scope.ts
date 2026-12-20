// Scope: whether this Hub instance may take in facts about a source, answered
// from the verified source bindings (OP-ID-11) and nothing else.
import { isRefusal } from "../core/source-bindings/refusals.ts";
import type { SourceBindings } from "../core/source-bindings/service.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import { refusalCause } from "./defect.ts";

export type ScopeAnswer =
  /** This instance holds the source at this authority generation. */
  | { readonly kind: "served"; readonly authorityGeneration: number }
  /** A verified answer says it does not. */
  | { readonly kind: "outside" }
  /** The binding could not be verified now, so nothing may be concluded. */
  | { readonly kind: "unavailable"; readonly cause: string };

export interface SourceScope {
  check(subject: SourceSubject): Promise<ScopeAnswer>;
}

const OUTSIDE = { kind: "outside" } as const satisfies ScopeAnswer;

const unavailable = (cause: string) =>
  ({ kind: "unavailable", cause }) as const satisfies ScopeAnswer;

export interface BindingScopeOptions {
  readonly registries: readonly Pick<SourceBindings, "covers" | "verify">[];
  readonly instanceId: string;
  /** Keep a verified answer for `forMs` instead of asking the registry at every
   * check. A source that moved away can be served that much longer. When
   * `outsideForMs` is set, the first unbound answer expires after
   * `outsideForMs` and consecutive unbound checks back off exponentially up to
   * `outsideMaxForMs` (default 5 minutes), so newly bound sources are accepted
   * within seconds while permanently unbound sources cannot spend the registry
   * budget. */
  readonly reuse?: {
    readonly forMs: number;
    readonly outsideForMs?: number;
    readonly outsideMaxForMs?: number;
    readonly nowMs: () => number;
  };
}

/** Only a managed binding pinned to this instance serves a source. A source
 * that no registry covers is outside; one that several registries cover, or
 * whose verification fails, stays unknown. */
async function verify(
  { registries, instanceId }: BindingScopeOptions,
  subject: SourceSubject,
): Promise<ScopeAnswer> {
  const [registry, ...others] = registries.filter((candidate) =>
    candidate.covers(subject),
  );
  if (registry === undefined) return OUTSIDE;
  if (others.length > 0) return unavailable("several-registries");
  const binding = await registry.verify(subject);
  if (isRefusal(binding))
    return unavailable(refusalCause(binding.code, binding.reason));
  return binding.mode === "managed" && binding.pinnedInstanceId === instanceId
    ? { kind: "served", authorityGeneration: binding.authorityGeneration }
    : OUTSIDE;
}

/** The scope the given registries prove. */
export function createBindingScope(options: BindingScopeOptions): SourceScope {
  const { reuse } = options;
  if (!reuse) return { check: (subject) => verify(options, subject) };
  const { forMs, nowMs } = reuse;
  const outsideForMs = Math.min(forMs, reuse.outsideForMs ?? forMs);
  const outsideMaxForMs = Math.min(
    forMs,
    Math.max(outsideForMs, reuse.outsideMaxForMs ?? 300_000),
  );
  const kept = new Map<
    string,
    {
      readonly answer: ScopeAnswer;
      readonly askedAtMs: number;
      readonly ttlMs: number;
      readonly outsideStreak: number;
    }
  >();
  const asking = new Map<string, Promise<ScopeAnswer>>();

  /** One verification of a source at a time; every check meanwhile shares it. */
  function ask(key: string, subject: SourceSubject): Promise<ScopeAnswer> {
    const running = asking.get(key);
    if (running !== undefined) return running;
    const started = verify(options, subject).finally(() => asking.delete(key));
    asking.set(key, started);
    return started;
  }

  return {
    async check(subject) {
      const key = subjectKey(subject);
      const askedAtMs = nowMs();
      const last = kept.get(key);
      const age = last ? askedAtMs - last.askedAtMs : -1;
      if (last && age >= 0 && age < last.ttlMs) return last.answer;
      const answer = await ask(key, subject);
      // Webhooks can name any number of sources, so answers past their time go.
      for (const [old, entry] of kept)
        if (old !== key && askedAtMs - entry.askedAtMs >= entry.ttlMs)
          kept.delete(old);
      // An outage proves nothing, so the next check asks again.
      if (answer.kind === "unavailable") {
        kept.delete(key);
      } else if (answer.kind === "outside") {
        const streak =
          (last?.answer.kind === "outside" ? last.outsideStreak : 0) + 1;
        const ttlMs = Math.min(
          outsideMaxForMs,
          outsideForMs * 2 ** Math.min(streak - 1, 10),
        );
        kept.set(key, { answer, askedAtMs, ttlMs, outsideStreak: streak });
      } else {
        kept.set(key, { answer, askedAtMs, ttlMs: forMs, outsideStreak: 0 });
      }
      return answer;
    },
  };
}
