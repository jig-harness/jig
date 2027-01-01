// Scope: which pull requests wait for the person who looks: those that they may
// merge, and those whose review was asked of them by name. Others find them in
// Work.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { placeOf } from "./inbox-kinds.ts";
import { kindOf, READY_FROM_WORK, REVIEW_ASKED } from "./inbox-words.ts";
import type { LiveState } from "./live-viewer.ts";
import { mergeStatus } from "./merge-evidence.ts";
import { readyRowOccurrence } from "./merges-asked.ts";
import type { PersonalWrites } from "./personal-write.ts";
import { mayBeAsked, reviewAsked } from "./review-asked.ts";
import type { SentAnswers } from "./sent-answers.ts";

export type Reader = Pick<LiveState, "authority" | "now"> & {
  readonly view:
    | Pick<NonNullable<LiveState["view"]>, "rows" | "inbox">
    | undefined;
};

const isPullItem = (item: ViewerInboxItem): boolean => placeOf(item) === "pull";

const mayMerge = (authority: LiveState["authority"]) =>
  !authority || authority.capabilities.includes("work.merge");

const openPullStatus = (row: ViewerRowUpdate, now: number) =>
  row.prNumber !== undefined && !row.isDraft && row.closedAtMs == null
    ? mergeStatus(row, now)
    : undefined;

/** Auto-merge is on, so a ready one waits for nobody. */
export const mergesItself = (row: ViewerRowUpdate, now: number): boolean =>
  (row.autoMergeUntilMs ?? 0) > now;

function waitingKind(
  row: ViewerRowUpdate,
  { authority, now }: Pick<Reader, "authority" | "now">,
): "merge-ready" | "review-ready" | undefined {
  const status = openPullStatus(row, now);
  if (!status) return undefined;
  if (status === "ready" && mayMerge(authority) && !mergesItself(row, now))
    return "merge-ready";
  return reviewAsked(row, authority) ? "review-ready" : undefined;
}

/** A ready merge or a review asked of the person by name. */
export function isTheirs(
  row: ViewerRowUpdate,
  reader: Pick<Reader, "authority" | "now">,
): boolean {
  return !reader.authority || waitingKind(row, reader) !== undefined;
}

function fromRow(
  row: ViewerRowUpdate,
  state: Reader,
): ViewerInboxItem | undefined {
  const category = waitingKind(row, state);
  if (!category) return undefined;
  const merge = category === "merge-ready";
  const { workId, repoId, prNumber, title } = row;
  return {
    inboxId: `${merge ? READY_FROM_WORK : REVIEW_ASKED}${workId}`,
    ...(merge
      ? {
          occurrenceId: readyRowOccurrence(
            workId,
            row.mergeTarget?.headSha ?? String(row.evidenceRevision),
          ),
        }
      : {}),
    workId,
    repoId,
    category,
    summary: `${merge ? "Ready to merge" : "Review requested"}: ${[`PR #${prNumber}`, title].filter(Boolean).join(" · ")}`,
    // The row does not say when an item began to wait.
    createdAtMs: 0,
  };
}

/** Whether the Hub's card about a pull request waits for this person. */
function isTheirCard(
  item: ViewerInboxItem,
  row: ViewerRowUpdate | undefined,
  state: Reader,
): boolean {
  if (row) return isTheirs(row, state);
  const { authority } = state;
  return !authority || (item.category === "merge-ready" && mayMerge(authority));
}

/** What the Hub sent for this person, one item for each pull request, and the
 * pull requests that need none from their row. */
function fromHub(state: Reader, rows: ReadonlyMap<string, ViewerRowUpdate>) {
  const items: ViewerInboxItem[] = [];
  const told = new Set<string>();
  for (const item of state.view?.inbox.values() ?? []) {
    const { workId } = item;
    if (isPullItem(item)) {
      if (told.has(workId) || !isTheirCard(item, rows.get(workId), state))
        continue;
      told.add(workId);
    } else if (kindOf(item) === "unknown-merge") {
      // Nobody knows how its merge ended, which that item asks.
      told.add(workId);
    }
    items.push(item);
  }
  return { items, told };
}

/** One item per waiting pull, using the Hub's card when it sent one. Only the
 * live feed says what waits, so that every page of the dashboard counts the
 * same, whichever lists it has read. */
export function theirItems(state: Reader): readonly ViewerInboxItem[] {
  const rows = state.view?.rows ?? new Map<string, ViewerRowUpdate>();
  const { items, told } = fromHub(state, rows);
  for (const row of rows.values()) {
    const item = told.has(row.workId) ? undefined : fromRow(row, state);
    if (item) items.push(item);
  }
  return items;
}

export const itemIsSettled = (
  item: ViewerInboxItem,
  writes: PersonalWrites,
  answers: SentAnswers | undefined,
): boolean => writes.answered(item) || answers?.settled(item) === true;

/** What waits for this person, without what this page has settled. */
export const waitingItems = (
  state: LiveState,
  isSettled: (item: ViewerInboxItem) => boolean,
): readonly ViewerInboxItem[] =>
  state.kept ? [] : theirItems(state).filter((item) => !isSettled(item));

/** The pull requests of one person, for the tab that lists them. */
export interface TheirPulls {
  readonly isTheirs: (row: ViewerRowUpdate) => boolean;
  readonly mayMerge: boolean;
  /** Those that wait for the person, by their work. */
  readonly waiting: ReadonlyMap<string, ViewerInboxItem>;
}

export function theirPulls(
  state: Reader,
  isSettled: (item: ViewerInboxItem) => boolean,
): TheirPulls {
  const waiting = new Map(
    theirItems(state)
      .filter((item) => isPullItem(item) && !isSettled(item))
      .map((item) => [item.workId, item]),
  );
  return {
    isTheirs: (row) => isTheirs(row, state),
    mayMerge: mayMerge(state.authority),
    waiting,
  };
}

/** The open pull requests that only Work lists. */
export interface Elsewhere {
  readonly notReady: number;
  readonly forOthers: number;
  /** Ready ones that Jig merges without a press. */
  readonly automatic: number;
  /** The review of one of them was asked of a team. */
  readonly ofTeams: boolean;
  /** Somebody is asked by name where the Hub knows no login of the person. */
  readonly unknownLogin: boolean;
}

/** The open pull requests that the tab leaves to Work. `kept` are those that
 * stopped being ready and still have their place on the tab. */
export function elsewhereCounts(
  { authority, view, now }: Reader,
  pulls: TheirPulls,
  kept: readonly { readonly row: ViewerRowUpdate }[],
): Elsewhere {
  const listed = new Set(kept.map(({ row }) => row.workId));
  const open = [...(view?.rows.values() ?? [])].filter(
    (row) =>
      row.prNumber !== undefined &&
      !listed.has(row.workId) &&
      !pulls.waiting.has(row.workId),
  );
  const states = open.map((row) => ({ row, status: mergeStatus(row, now) }));
  return {
    notReady: states.filter(({ status }) => status && status !== "ready")
      .length,
    forOthers: states.filter(
      ({ row, status }) =>
        status === "ready" && !mergesItself(row, now) && !pulls.isTheirs(row),
    ).length,
    automatic: states.filter(
      ({ row, status }) => status === "ready" && mergesItself(row, now),
    ).length,
    // A team has the name of its organization before its own, a login never.
    ofTeams: states.some(
      ({ row, status }) =>
        status && row.requestedReviewers?.some((name) => name.includes("/")),
    ),
    unknownLogin: states.some(
      ({ row, status }) => status && mayBeAsked(row, authority),
    ),
  };
}
