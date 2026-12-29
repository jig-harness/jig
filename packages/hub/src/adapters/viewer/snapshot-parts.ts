// Scope: a snapshot of more items than the Hub reads at once. It is read in
// parts, each at its own moment. The parts go through the items by work ID,
// which never changes, so no item is in two parts and none is passed over.
// Running work comes in the first part. Every page names the position of the
// first one, so the feed tells what changed while the parts were read.
import type { FeedPosition } from "../../storage/index.ts";

/** Where the next part of a snapshot goes on. */
export interface PartStart {
  /** The last work ID of the part before. */
  readonly after: string;
  /** Running work of the first part, which no later part shows again. */
  readonly shown: ReadonlySet<string>;
  /** The members of a dashboard at its first part. The feed tells who joined
   * since, and could not tell that one of those had left again. */
  readonly members?: ReadonlySet<string> | undefined;
}

/** Items that this part leaves to the next one. */
export interface PartRest {
  readonly after: string;
  readonly remaining: number;
  /** Running work of this part that comes after `after`. */
  readonly ahead: readonly string[];
}

/** The page of a snapshot in parts that a cursor belongs to. */
export interface PartCursor {
  /** The query, which a later part has to repeat. */
  readonly query: string;
  /** What the first part was read at, and is named by every page. */
  readonly root?:
    | {
        readonly watermark: number;
        readonly position: FeedPosition;
        readonly inboxStamp?: string | undefined;
        readonly healthStamp: string;
      }
    | undefined;
  /** Rows of the parts before this one. */
  readonly earlier: number;
  readonly remaining: number;
  readonly after: string;
  /** Until when the next part may be asked for. */
  readonly untilMs: number;
  /** The stamp of the kept set of running work that was shown first. */
  readonly ahead?: string | undefined;
}

/** Where a later part starts, and what its first part was read at. */
export interface PartBefore extends Omit<PartStart, "after"> {
  readonly part: PartCursor;
  readonly root: NonNullable<PartCursor["root"]>;
  readonly roster?: string | undefined;
}

/** Read the first part, or the one after `before`. A part without rows is
 * passed over, because it would look like the end of the list. The rows that
 * follow then still have the position and the Inbox of the first read, or what
 * changed since in the part passed over would be told nowhere. */
export async function readPart<
  T extends {
    readonly rows: readonly unknown[];
    readonly members?: readonly string[];
    readonly rest?: PartRest;
  },
>(read: (from?: PartStart) => Promise<T>, before: PartBefore | undefined) {
  const first = await read(before && { ...before, after: before.part.after });
  let built = first;
  const shown = before?.shown ?? new Set(built.rest?.ahead);
  const members = before?.members ?? (built.members && new Set(built.members));
  while (built.rest && !built.rows.length)
    built = await read({ after: built.rest.after, shown, members });
  if (built !== first) {
    const { rows, rest } = built;
    const { rest: _passed, ...context } = first;
    built = { ...context, rows, ...(rest ? { rest } : {}) } as T;
  }
  return { built, shown };
}

/** Whom the feed of a dashboard compares with: all members when it is read in
 * parts, or else those that have a row. */
export const shownIds = ({
  members,
  rows,
}: {
  readonly members?: readonly string[];
  readonly rows: readonly { readonly workId: string }[];
}) => members ?? rows.map(({ workId }) => workId);

/** What the pages of a part carry on, or undefined when it is all there is. */
export function partCursor(
  query: string,
  before: PartBefore | undefined,
  rest: PartRest | undefined,
  shown: ReadonlySet<string>,
  untilMs: number,
  remember: (ids: ReadonlySet<string>) => string,
): PartCursor | undefined {
  if (!before && !rest) return undefined;
  return {
    query,
    root: before?.root,
    earlier: before?.part.earlier ?? 0,
    remaining: rest?.remaining ?? 0,
    after: rest?.after ?? "",
    untilMs,
    ahead: before
      ? before.part.ahead
      : shown.size
        ? remember(shown)
        : undefined,
  };
}

/** Choose the items of one part. A snapshot that fits is one part. */
export function snapshotPart(
  workIds: readonly string[],
  maxRows: number,
  running: () => readonly string[],
  from?: PartStart,
): { readonly page: readonly string[]; readonly rest?: PartRest } {
  if (!from && workIds.length <= maxRows) return { page: workIds };
  const asked = new Set(workIds);
  const first = from ? [] : running().filter((id) => asked.has(id));
  const front = new Set(first.slice(0, maxRows));
  const others = workIds
    .filter((id) =>
      from
        ? id > from.after &&
          !from.shown.has(id) &&
          (from.members?.has(id) ?? true)
        : !front.has(id),
    )
    .sort((a, b) => (a < b ? -1 : 1));
  const taken = others.slice(0, maxRows - front.size);
  const after = taken.at(-1) ?? from?.after ?? "";
  const remaining = others.length - taken.length;
  return {
    page: [...front, ...taken],
    ...(remaining
      ? {
          rest: {
            after,
            remaining,
            ahead: [...front].filter((id) => id > after),
          },
        }
      : {}),
  };
}
