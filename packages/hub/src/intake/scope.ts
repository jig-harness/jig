// Scope: whether this Hub instance may take in facts about a source, answered
// from the verified source bindings (OP-ID-11) and nothing else.
import type { TrackerBinding } from "../core/source-bindings/mode-record.ts";
import { isRefusal } from "../core/source-bindings/refusals.ts";
import type { SourceBindings } from "../core/source-bindings/service.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import { refusalCause } from "./defect.ts";

export type ScopeAnswer =
  /** This instance holds the source at this authority generation. */
  | {
      readonly kind: "served";
      readonly authorityGeneration: number;
      readonly trackerBinding?: TrackerBinding;
    }
  /** A verified answer says it does not. */
  | { readonly kind: "outside" }
  /** The binding could not be verified now, so nothing may be concluded. */
  | { readonly kind: "unavailable"; readonly cause: string };

export interface SourceScope {
  check(subject: SourceSubject): Promise<ScopeAnswer>;
}

const OUTSIDE_REUSE_MS = 5_000;

const OUTSIDE = { kind: "outside" } as const satisfies ScopeAnswer;

const unavailable = (cause: string) =>
  ({ kind: "unavailable", cause }) as const satisfies ScopeAnswer;

export interface BindingScopeOptions {
  readonly registries: readonly Pick<SourceBindings, "covers" | "verify">[];
  readonly instanceId: string;
  /** Keep a verified answer for `forMs` instead of asking the registry at every
   * check. A source that moved away can be served that much longer. */
  readonly reuse?: { readonly forMs: number; readonly nowMs: () => number };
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
    ? {
        kind: "served",
        authorityGeneration: binding.authorityGeneration,
        ...(binding.trackerBinding === undefined
          ? {}
          : { trackerBinding: binding.trackerBinding }),
      }
    : OUTSIDE;
}

/** The scope the given registries prove. */
export function createBindingScope(options: BindingScopeOptions): SourceScope {
  const { reuse } = options;
  if (!reuse) return { check: (subject) => verify(options, subject) };
  const { forMs, nowMs } = reuse;
  const kept = new Map<
    string,
    { readonly answer: ScopeAnswer; readonly askedAtMs: number }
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
      if (
        last &&
        age >= 0 &&
        age < (last.answer.kind === "outside" ? OUTSIDE_REUSE_MS : forMs)
      )
        return last.answer;
      const answer = await ask(key, subject);
      // Webhooks can name any number of sources, so answers past their time go.
      for (const [old, entry] of kept)
        if (askedAtMs - entry.askedAtMs >= forMs) kept.delete(old);
      // An outage proves nothing, so the next check asks again.
      if (answer.kind === "unavailable") kept.delete(key);
      else kept.set(key, { answer, askedAtMs });
      return answer;
    },
  };
}
