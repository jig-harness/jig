// Scope: the change areas of a Work row's pull request. They belong to the
// head the row shows: facts read at another head are never sent as current.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { WorkItem } from "../../storage/index.ts";

type Row = Pick<ViewerRowUpdate, "changeAreas">;

/** A pull row's change areas, or why they are unknown. Rows the Hub does not
 * read pulls for carry nothing. */
export function changeAreasOf({
  item,
  pullJudgment,
}: Pick<WorkItem, "item" | "pullJudgment">): Row {
  const { headSha } = item;
  if (item.kind !== "pull" || !pullJudgment || !headSha) return {};
  const changed = pullJudgment.changedFiles;
  if (!changed || changed.headSha !== headSha)
    return {
      changeAreas: { headSha, state: "unknown", reason: "files-unread" },
    };
  const areas = changed.areas ?? {
    state: "unknown",
    reason: "declaration-unread",
  };
  if (areas.state === "unknown")
    return { changeAreas: { headSha, state: "unknown", reason: areas.reason } };
  return {
    changeAreas: {
      headSha,
      state: "known",
      revision: areas.revision,
      areas: areas.areas.map((lines) => ({ ...lines })),
      highRiskAdditions: areas.highRisk.additions,
      highRiskDeletions: areas.highRisk.deletions,
    },
  };
}
