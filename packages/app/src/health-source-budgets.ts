import type { ViewerHealthSummary } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { utcText } from "./wall-time.ts";

export function sourceBudgetFacts(
  health: ViewerHealthSummary,
  now: number,
): HTMLElement[] {
  const waits = health.sourceBudgetWaits?.filter(
    (wait) => wait.retryAtMs > now,
  );
  if (!waits?.length) return [];
  return [
    h(
      "article",
      "health-fact",
      h("h3", "", "GitHub request budget"),
      h(
        "ul",
        "health-list",
        ...waits.map(
          ({
            ownerId,
            repositoryId,
            activity,
            resource,
            limit,
            used,
            retryAtMs,
          }) =>
            h(
              "li",
              "",
              `GitHub owner ${ownerId}${repositoryId === null ? "" : ` · Repository ${repositoryId}`}`,
              h(
                "p",
                "",
                activity === "background"
                  ? "Background reads"
                  : "Publishing, claims and repairs",
              ),
              h(
                "p",
                "muted",
                limit === null
                  ? ""
                  : `${used} of ${limit} ${resource === "graphql" ? "GraphQL points" : "requests"} used · `,
                "Retry after ",
                h("time", "", utcText(retryAtMs)),
              ),
            ),
        ),
      ),
    ),
  ];
}
