/** Builders for the priorities record and local-override tests. */
import type { PrioritiesRecord } from "../../../packages/harness/src/shared/priorities/record.ts";

export const SCOPE = "acme/widgets";

/** A repository record with one objective per class, each selecting one epic. */
export function record(over: Partial<PrioritiesRecord> = {}): PrioritiesRecord {
  return {
    level: "repository",
    scope: SCOPE,
    revision: 1,
    objectives: [
      objective("core-goal", "core", ["#100"]),
      objective("tactical-goal", "tactical", ["#200"]),
      objective("peripheral-goal", "peripheral", ["#300"]),
    ],
    ...over,
  };
}

export function objective(
  id: string,
  cls: "core" | "tactical" | "peripheral",
  keys: string[],
  share?: number,
): PrioritiesRecord["objectives"][number] {
  return {
    id,
    class: cls,
    purpose: `the ${id} purpose`,
    endState: `the ${id} end state`,
    owner: "maintainers",
    epics: [{ scope: SCOPE, keys }],
    ...(share === undefined ? {} : { share }),
  };
}
