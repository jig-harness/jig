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
  /** Why a pull request is not in `open`. */
  openMissing: string;
  /** The changed files of each pull request, read at the head and base the forge lists now. */
  files: ReadonlyMap<number, readonly string[]>;
  /** Why a pull request's files are not in `files`. */
  filesMissing: ReadonlyMap<number, string>;
  catalog: ChangeAreaCatalog | null;
  /** Why `catalog` is `null`. */
  catalogMissing: string;
  /** This host's pickup holds; `null` when they did not read. */
  holds: readonly PersonPickupHold[] | null;
  /** Why `holds` is `null`. */
  holdsMissing: string;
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
  /** Why the listing of open pull requests did not read; absent when it did. */
  openUnread?: string | undefined;
  prFiles?: Pick<FilesObservation, "evidence"> | undefined;
  overlap?: Pick<OverlapFacts, "catalog" | "catalogMissing"> | undefined;
  pickups: readonly WantedItem[];
  claimed: readonly ClaimedItem[] | null;
  /** The state root the holds are under; the host's own unless a check names one. */
  root?: string;
}): RepoEvidence {
  const holds = personPickupHolds(observed.slug, observed.root);
  const reads = observed.prFiles?.evidence ?? [];
  return {
    open: new Map(observed.open.map((pr) => [pr.number, pr])),
    openMissing:
      observed.openUnread ??
      "this tick's listing of open pull requests lacks it",
    // An aged read holds an earlier comparison's files, which say nothing of the files now.
    files: new Map(
      reads.flatMap((read) =>
        read.status === "fresh" || read.status === "cached"
          ? [[read.pr, read.files] as const]
          : [],
      ),
    ),
    filesMissing: new Map(
      reads.flatMap((read) =>
        "reason" in read ? [[read.pr, read.reason] as const] : [],
      ),
    ),
    catalog: observed.overlap?.catalog ?? null,
    catalogMissing:
      observed.overlap?.catalogMissing ?? "no change-area catalog was read",
    holds: holds.ok ? holds.value : null,
    holdsMissing: holds.ok
      ? ""
      : `this host's pickup holds did not read: ${holds.failure.reason}`,
    priorities: prioritiesOf([
      ...(observed.claimed ?? []),
      ...observed.pickups,
    ]),
  };
}
