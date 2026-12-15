/**
 * What one repository's observe phase hands the line's evidence
 * (`line-evidence.ts`): the open pull requests, their changed files, the
 * change-area catalog, the pickup holds and the items' priorities, each from
 * a read the tick makes anyway. Nothing here asks the forge or the tracker.
 */
import type { ChangeAreaCatalog } from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import type { ListedPr } from "./forge.ts";
import type { LinePriority } from "./line-evidence-contract.ts";
import type { OverlapFacts } from "./overlap-observe.ts";
import {
  type PersonPickupHold,
  personPickupHolds,
} from "./person-pickup-holds.ts";
import type { FilesObservation } from "./sources/pr-files.ts";
import type { ClaimedItem, WantedItem } from "./types.ts";

export interface RepoEvidence {
  /** The open pull requests the forge listed, by number. */
  open: ReadonlyMap<number, ListedPr>;
  /** The changed files of each pull request whose files were read. */
  files: ReadonlyMap<number, readonly string[]>;
  catalog: ChangeAreaCatalog | null;
  /** Why `catalog` is `null`. */
  catalogMissing: string;
  /** This host's pickup holds; `null` when they did not read. */
  holds: readonly PersonPickupHold[] | null;
  /** Each item's priority, by its key, as the tracker read of this tick gave it. */
  priorities: ReadonlyMap<string, LinePriority["value"]>;
}

const PRIORITIES: readonly LinePriority["value"][] = [
  "unset",
  "urgent",
  "high",
  "medium",
  "low",
];

/** The priorities of the items whose tracker read carried one. */
function prioritiesOf(
  items: ReadonlyArray<Pick<WantedItem, "key" | "queueIssue">>,
): Map<string, LinePriority["value"]> {
  return new Map(
    items.flatMap(({ key, queueIssue }) => {
      const value = PRIORITIES[queueIssue?.priority ?? -1];
      return value === undefined ? [] : [[key, value] as const];
    }),
  );
}

/** The observe phase's reads as the evidence takes them. */
export function repoEvidence(observed: {
  slug: string;
  open: readonly ListedPr[];
  prFiles?: Pick<FilesObservation, "evidence"> | undefined;
  overlap?: Pick<OverlapFacts, "catalog" | "notes"> | undefined;
  pickups: readonly WantedItem[];
  claimed: readonly ClaimedItem[] | null;
}): RepoEvidence {
  const holds = personPickupHolds(observed.slug);
  return {
    open: new Map(observed.open.map((pr) => [pr.number, pr])),
    files: new Map(
      (observed.prFiles?.evidence ?? []).flatMap((read) =>
        read.status === "unread" ? [] : [[read.pr, read.files] as const],
      ),
    ),
    catalog: observed.overlap?.catalog ?? null,
    catalogMissing:
      observed.overlap?.notes[0] ?? "no change-area catalog was read",
    holds: holds.ok ? holds.value : null,
    priorities: prioritiesOf([
      ...(observed.claimed ?? []),
      ...observed.pickups,
    ]),
  };
}
