type Facet = "priority" | "type" | "size";

interface ScreenIssue {
  identifier: string;
  nativeType?: string | null;
  isEpic: boolean;
  priority: number;
  type: string | null;
  size: string | null;
  unavailableFacets?: Facet[];
}

interface ScreenReader {
  unavailableFacets?(
    type: string | null,
    facets: readonly Facet[],
    key: string,
    signal: AbortSignal,
    options: { editOnly: true },
  ): Promise<Facet[]>;
}

/** Check only empty fields, on the screen a repair would write through. Keep their values intact for ranking and admission. */
export async function withScreenCoverage<T extends ScreenIssue>(
  tracker: ScreenReader,
  issue: T,
  signal: AbortSignal,
  facets: readonly Facet[] = ["priority", "type", "size"],
): Promise<T & { unavailableFacets?: Facet[] }> {
  if (!tracker.unavailableFacets || issue.unavailableFacets !== undefined)
    return issue;
  const missing = facets.filter((f) =>
    f === "priority"
      ? issue.priority === 0
      : issue[f] === null && !(f === "size" && issue.isEpic),
  );
  if (!missing.length) return issue;
  signal.throwIfAborted();
  const unavailableFacets = await tracker.unavailableFacets(
    issue.nativeType ?? null,
    missing,
    issue.identifier,
    signal,
    { editOnly: true },
  );
  return { ...issue, unavailableFacets };
}
