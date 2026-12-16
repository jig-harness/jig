import type { Facet, PoolIssue, Tracker } from "../port.ts";

/** Check only empty fields. Keep their values intact for ranking and admission. */
export async function withScreenCoverage(
  tracker: Pick<Tracker, "unavailableFacets">,
  issue: PoolIssue,
  signal?: AbortSignal,
  facets: readonly Facet[] = ["priority", "type", "size"],
): Promise<PoolIssue> {
  if (!tracker.unavailableFacets || issue.unavailableFacets !== undefined)
    return issue;
  const missing = facets.filter((f) =>
    f === "priority"
      ? issue.priority === 0
      : issue[f] === null && !(f === "size" && issue.isEpic),
  );
  if (!missing.length) return issue;
  signal?.throwIfAborted();
  const unavailableFacets = await tracker.unavailableFacets(
    issue.nativeType ?? null,
    missing,
    issue.identifier,
    signal,
  );
  return { ...issue, unavailableFacets };
}
