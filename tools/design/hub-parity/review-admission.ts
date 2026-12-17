/** What an admission rechecks: the facts a walk is bound to, and the required review. */
import type { Fault } from "./review-faults.ts";
import type { ReviewHub } from "./review-hub.ts";
import type { Binding, Result } from "./review-types.ts";

/** The facts a handoff and a write recheck, the code each gives and its name in the faults. */
const RECHECKS = [
  ["grantRevision", "grant-stale", "grant"],
  ["authorityGeneration", "stale-generation", "authority"],
  ["headSha", "stale-revision", "head"],
  ["baseSha", "stale-revision", "base"],
  ["policyRevision", "stale-revision", "policy"],
  ["evidenceRevision", "stale-revision", "evidence"],
] as const;

/** The first fact that changed since the walk began, as its refusal code. */
export function staleFact(
  bound: Binding | undefined,
  hub: ReviewHub,
  place: "handoff" | "write",
  fault: Fault | undefined,
): string | null {
  const skips = (name: (typeof RECHECKS)[number][2] | "scope") =>
    fault === `${place}-ignores-${name}`;
  if (!hub.inScope && !skips("scope")) return "outside-scope";
  if (!bound) return null;
  const changed = RECHECKS.find(
    ([field, , name]) => bound[field] !== hub.current[field] && !skips(name),
  );
  return changed ? changed[1] : null;
}

/** What the required review is for. Another purpose is another requirement. */
const REQUIRED_PURPOSE = "code-review";

/** The facts that key the requirement, and the fault that skips each. */
const KEYS = [
  ["headSha", "result-ignores-head"],
  ["baseSha", "result-ignores-base"],
  ["policyRevision", "result-ignores-policy"],
  ["reviewerProfileRevision", "result-ignores-profile"],
  ["purpose", "result-ignores-purpose"],
] as const satisfies (readonly [keyof Result, Fault])[];

/** The results of the required review, each bound to the facts it was made for. */
export class RequiredReview {
  readonly #hub: ReviewHub;
  readonly #fault: Fault | undefined;
  readonly #results: Result[] = [];

  constructor(hub: ReviewHub, fault: Fault | undefined) {
    this.#hub = hub;
    this.#fault = fault;
  }

  #required() {
    const { headSha, baseSha, policyRevision } = this.#hub.current;
    const { reviewerProfileRevision } = this.#hub;
    return {
      headSha,
      baseSha,
      policyRevision,
      reviewerProfileRevision,
      purpose: REQUIRED_PURPOSE,
    };
  }

  record(step: Result): void {
    this.#results.push({ ...this.#required(), ...step });
  }

  /** Only a complete result for the requirement in force now. */
  satisfied(): boolean {
    const required = this.#required();
    return this.#results.some(
      (r) =>
        (r.coverage === "complete" ||
          this.#fault === "accept-partial-result") &&
        KEYS.every(
          ([key, skipped]) =>
            r[key] === required[key] || this.#fault === skipped,
        ),
    );
  }
}
