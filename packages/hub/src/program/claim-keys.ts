// Scope: the setting that puts the source instance into the claim keys the Hub
// stores, and the refusal to start without it when those keys need it.
import { sourceKindOf } from "@jig/protocol/source-kind";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { Refusal } from "./failure.ts";
import { fail } from "./fields.ts";

/** Whether a stored claim key names its source instance. A key without it can't
 * tell two instances of one kind apart, so such a configuration needs it on. */
export function sourceInstanceClaimKeysOption(
  value: unknown,
  subjects: readonly SourceSubject[],
): boolean {
  if (value !== undefined && typeof value !== "boolean")
    return fail("Invalid sourceInstanceClaimKeys");
  if (value) return true;
  const instances = new Set(
    subjects.map((subject) =>
      subject.kind === "repository"
        ? subject.forgeId
        : subject.trackerInstanceId,
    ),
  );
  const kinds = new Set<string>();
  for (const kind of [...instances].map(sourceKindOf)) {
    if (kinds.has(kind))
      // The command prints a refusal's own words, and of a problem only its code.
      throw new Refusal(
        "invalid-configuration",
        undefined,
        `two sources of kind ${kind} are configured, but the Hub's claims do not name the one an issue belongs to. Set "sourceInstanceClaimKeys": true, or configure one source of kind ${kind}`,
      );
    kinds.add(kind);
  }
  return false;
}
