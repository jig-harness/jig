// Scope: optional repository filters for the idle pickup lane.
import { exact, fail, list } from "./fields.ts";

export interface IdleFillPolicy {
  readonly readyLabel: string;
  readonly states?: readonly string[];
  readonly types?: readonly string[];
  readonly labels?: readonly string[];
  readonly excludeLabels?: readonly string[];
  readonly lowestPriority?: number;
  readonly limit: number;
}

const normalized = (name: string) => name.toLowerCase();
const nameOf = (value: unknown) =>
  typeof value === "string" &&
  /^(?=.{1,64}$)[^\s\p{Cc}](?:[^\p{Cc}]*[^\s\p{Cc}])?$/u.test(value)
    ? normalized(value)
    : fail("Invalid name in idleFill");

export function idleFillPolicy(value: undefined): undefined;
export function idleFillPolicy(value: object): IdleFillPolicy;
export function idleFillPolicy(value: unknown): IdleFillPolicy | undefined;
export function idleFillPolicy(value: unknown): IdleFillPolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return fail("Invalid idleFill");
  const { states, types, labels, excludeLabels, lowestPriority, ...required } =
    value as Record<string, unknown>;
  exact(required, ["readyLabel", "limit"]);
  const { readyLabel, limit } = required;
  const filters = Object.fromEntries(
    Object.entries({ states, types, labels, excludeLabels }).flatMap(
      ([key, entries]) => {
        return entries === undefined
          ? []
          : [[key, list(entries, `idleFill.${key}`, 20, nameOf, normalized)]];
      },
    ),
  );
  if (
    lowestPriority !== undefined &&
    (typeof lowestPriority !== "number" ||
      ![1, 2, 3, 4].includes(lowestPriority))
  )
    return fail("Invalid idleFill.lowestPriority");
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    return fail("Invalid idleFill.limit");
  const ready = nameOf(readyLabel);
  if (
    filters.excludeLabels?.some(
      (label) => label === ready || filters.labels?.includes(label),
    )
  )
    return fail("Conflicting labels in idleFill");
  return {
    ...filters,
    readyLabel: String(readyLabel),
    ...(lowestPriority === undefined ? {} : { lowestPriority }),
    limit,
  };
}

interface IdleFillCandidate {
  readonly labels: readonly string[];
  readonly type: string | null;
  readonly priority: number | null;
  readonly inCoreObjective: boolean;
}

export function matchesIdleFill(
  policy: IdleFillPolicy,
  candidate: IdleFillCandidate,
): boolean {
  const { priority, type, inCoreObjective } = candidate;
  return (
    (policy.lowestPriority === undefined ||
      (priority !== null &&
        priority >= 1 &&
        priority <= policy.lowestPriority)) &&
    (priority === 1 ||
      (priority === 2 && type?.toLowerCase() === "bug") ||
      inCoreObjective) &&
    matchesIdleFillSelection(policy, candidate)
  );
}

export function matchesIdleFillSelection(
  policy: IdleFillPolicy,
  { labels, type }: Pick<IdleFillCandidate, "labels" | "type">,
): boolean {
  const known = new Set(labels.map(normalized));
  const kind = type === null ? null : normalized(type);
  return (
    known.has(normalized(policy.readyLabel)) &&
    (!policy.states || policy.states.some((state) => known.has(state))) &&
    (!policy.types || (kind !== null && policy.types.includes(kind))) &&
    (!policy.labels || policy.labels.some((label) => known.has(label))) &&
    !policy.excludeLabels?.some((label) => known.has(label)) &&
    ![...known].some(
      (label) =>
        label === "hitl" ||
        label.startsWith("hitl:") ||
        label === "manual-ops" ||
        label === "type:epic",
    ) &&
    kind !== "epic"
  );
}
