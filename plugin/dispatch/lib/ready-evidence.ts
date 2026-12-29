/**
 * What ranks each Ready card and what merging it does
 * (`LineMergeEvidence`): computed once a tick from the board's own read of
 * the pull requests, the repository's change-area catalog and the pickup
 * holds, so no card costs a request. A fact one of those reads lacks is
 * `null` with a gap that says why.
 */
import type { ChangeAreaCatalog } from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import { areasTouched, highRiskLines } from "./area-risk.ts";
import type { BoardCard } from "./board.ts";
import type { LineReady } from "./dashboard-contract.ts";
import type {
  LineEvidenceGap,
  LineMergeEvidence,
  LineMergeRelease,
  LinePriority,
  LineRecheck,
} from "./line-evidence-contract.ts";
import { type PersonPickupHold, selfChecked } from "./person-pickup-holds.ts";

/** What the evidence of one repository's cards is computed from. */
export interface MergeFacts {
  cards: readonly BoardCard[];
  catalog: ChangeAreaCatalog | null;
  catalogMissing: string;
  holds: readonly PersonPickupHold[] | null;
  /** Why `holds` is `null`. */
  holdsMissing: string;
  priorityOf: (pr: number) => LinePriority | null;
  /** The card the line before held for a pull request. */
  before: (pr: number) => LineReady | undefined;
  /** The tick's own time. */
  at: string;
  /** The pull requests the board read could not place this tick; their facts were not read as cards. */
  unplaced?: readonly number[];
}

/** A fact, or the reason it is not known. */
type Known<T> = { value: T } | { missing: string };

const SIZE_UNREAD = "the board's read did not say how large its diff is";
const FILES_UNREAD =
  "its changed files were not all read: one read holds a hundred files";

/** The pickups whose hold waits for `pr`'s merge by its own recorded condition and is not settled. A hold a person releases has no condition to meet. */
function releasesOf(
  pr: number,
  holds: readonly PersonPickupHold[],
): LineMergeRelease[] {
  return holds
    .filter(
      (hold) =>
        selfChecked(hold) &&
        hold.condition?.kind === "pr-merged" &&
        hold.condition.pr === pr,
    )
    .map(({ item, title, url }) => ({ item, title, url }));
}

/** The other Ready cards into the same branch that change some of `card`'s files, the most shared first; those whose branch or files did not all read, and the peers the board could not place, are named apart. */
function recheckOf(
  card: BoardCard,
  cards: readonly BoardCard[],
  unplaced: readonly number[],
): { recheck: LineRecheck[]; unread: number[] } {
  const own = new Set(card.pullDiff?.files?.map((file) => file.path));
  const beside = cards.filter(
    (other) =>
      other.number !== card.number &&
      other.place === "ready" &&
      // One whose size did not read may well merge into the same branch.
      (other.pullDiff === undefined ||
        other.pullDiff.branch === card.pullDiff?.branch),
  );
  const unread = new Set(
    beside
      .filter((other) => (other.pullDiff?.files ?? null) === null)
      .map((other) => other.number),
  );
  for (const number of unplaced) if (number !== card.number) unread.add(number);
  return {
    recheck: beside
      .map((other) => ({
        pr: other.number,
        sharedFiles: (other.pullDiff?.files ?? []).filter((file) =>
          own.has(file.path),
        ).length,
      }))
      .filter((other) => other.sharedFiles > 0)
      .sort((a, b) => b.sharedFiles - a.sharedFiles || a.pr - b.pr),
    unread: [...unread].sort((a, b) => a - b),
  };
}

/** When the card was first placed in Ready to merge at this head, as the line before knows it: a card that left Ready since keeps the time on its own card. */
function readyAt(card: BoardCard, facts: MergeFacts): string | null {
  const before = facts.before(card.number);
  const ready = card.place === "ready" ? facts.at : null;
  if (before?.head !== card.head) return ready;
  return (
    before.evidence?.readyAt ??
    (before.place === "ready" && before.route === "facts"
      ? before.since
      : null) ??
    ready
  );
}

/** What each file-bound fact needs: the whole file list, and the catalog for the ones that name areas. */
function fileFacts(
  card: BoardCard,
  facts: MergeFacts,
): {
  highRiskLines: Known<number>;
  areas: Known<LineMergeEvidence["areas"]>;
  recheck: Known<LineRecheck[]>;
  unread: number[];
} {
  const files = card.pullDiff?.files ?? null;
  if (files === null) {
    const missing = card.pullDiff === undefined ? SIZE_UNREAD : FILES_UNREAD;
    return {
      highRiskLines: { missing },
      areas: { missing },
      recheck: { missing },
      unread: [],
    };
  }
  const { recheck, unread } = recheckOf(
    card,
    facts.cards,
    facts.unplaced ?? [],
  );
  const { catalog } = facts;
  return {
    ...(catalog === null
      ? {
          highRiskLines: { missing: facts.catalogMissing },
          areas: { missing: facts.catalogMissing },
        }
      : {
          highRiskLines: { value: highRiskLines(files, catalog) },
          areas: {
            value: areasTouched(
              files.map((file) => file.path),
              catalog,
            ),
          },
        }),
    recheck: { value: recheck },
    unread,
  };
}

/** One card's evidence. */
export function mergeEvidence(
  card: BoardCard,
  facts: MergeFacts,
): LineMergeEvidence {
  const gaps: LineEvidenceGap[] = [];
  const take = <T>(field: string, known: Known<T>): T | null => {
    if ("value" in known) return known.value;
    gaps.push({ field, reason: known.missing });
    return null;
  };
  const orMissing = <T>(value: T | null | undefined, missing: string) =>
    value === null || value === undefined ? { missing } : { value };
  const { pullDiff: diff } = card;
  const { unread, ...files } = fileFacts(card, facts);
  if (unread.length > 0)
    gaps.push({
      field: "recheck",
      reason: `the changed files of ${unread.map((pr) => `#${pr}`).join(", ")} were not all read, so a file they share is not listed`,
    });
  return {
    priority: take(
      "priority",
      orMissing(
        facts.priorityOf(card.number),
        "no tracker item it is linked to was read with a priority",
      ),
    ),
    releases: take(
      "releases",
      facts.holds === null
        ? { missing: facts.holdsMissing }
        : { value: releasesOf(card.number, facts.holds) },
    ),
    highRiskLines: take("highRiskLines", files.highRiskLines),
    changedLines: take(
      "changedLines",
      orMissing(
        diff === undefined ? null : diff.additions + diff.deletions,
        SIZE_UNREAD,
      ),
    ),
    changedFiles: take(
      "changedFiles",
      orMissing(diff?.changedFiles, SIZE_UNREAD),
    ),
    areas: take("areas", files.areas),
    recheck: take("recheck", files.recheck),
    base: {
      branch: take("base.branch", orMissing(diff?.branch, SIZE_UNREAD)),
      head: take(
        "base.head",
        orMissing(
          card.base,
          "the board's read did not say which commit of the base it was compared with",
        ),
      ),
    },
    head: card.head,
    readyAt: readyAt(card, facts),
    gaps,
  };
}
