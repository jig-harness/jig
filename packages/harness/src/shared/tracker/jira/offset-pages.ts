/**
 * Jira's offset-paged listings: `startAt`, `maxResults`, then `isLast` or
 * `total`. An item repeated across pages, or a page that says nothing about
 * whether it is the last, fails the read: the list moved under it, and a
 * shorter population is never presented as whole.
 *
 * Jira pages without a snapshot, so an item deleted while the read pages
 * shifts every later offset left and can move the next page's first item onto
 * the previous one. Each page after the first therefore re-reads the items
 * before its offset until it reaches one the read already kept; when the
 * listing moved left, the page is read once more from the first offset not
 * yet read. A walk-back of more than a page's worth of items fails the read.
 */

import { admitCommentPage } from "../comment-bounds.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import {
  idGuard,
  idKey,
  type JiraRequest,
  type JiraTransport,
  PAGE,
  shape,
} from "./transport.ts";

export interface OffsetOptions {
  /** The array in each page: `values`, `comments`, … */
  items: string;
  /** What tells items apart. */
  idOf: (item: Record<string, unknown>) => unknown;
  where: string;
  signal?: AbortSignal | undefined;
  /** The items are strings (label names), each read as `{name}`. */
  strings?: boolean;
  /** Items per page, `PAGE` when unset. */
  pageSize?: number;
  /**
   * Keep the first of an item seen again on a later page instead of failing
   * the read. Only for a listing the server pages without a snapshot and
   * whose items are their own identity, such as the site's label names: a
   * name added while the read pages shifts every later offset by one, so the
   * next page opens with the name the last one closed on.
   */
  dropRepeats?: boolean;
}

/** The items of one offset page, as records. */
function offsetItems(
  page: unknown,
  opts: OffsetOptions,
): Record<string, unknown>[] {
  if (!isRecord(page)) throw shape(opts.where, "a page is not an object");
  const items = page[opts.items];
  if (!Array.isArray(items))
    throw shape(opts.where, `a page has no ${opts.items} list`);
  return items.map((item, i) => {
    const wrapped =
      opts.strings === true && typeof item === "string" ? { name: item } : item;
    if (!isRecord(wrapped))
      throw shape(opts.where, `item ${i} is not an object`);
    return wrapped;
  });
}

/** Whether an offset page is the last, given where the next one would start. */
function lastOffsetPage(
  page: Record<string, unknown>,
  next: number,
  where: string,
): boolean {
  if (page.isLast === true) return true;
  if (typeof page.total === "number") return next >= page.total;
  if (page.isLast !== false)
    throw shape(where, "a page says neither isLast nor total");
  return false;
}

/** Whether an item belongs in the read: false for a repeat it may drop. */
function repeatFilter(opts: OffsetOptions): (id: unknown) => boolean {
  if (opts.dropRepeats !== true) {
    const guard = idGuard(opts.where);
    return (id) => {
      guard(id);
      return true;
    };
  }
  const seen = new Set<string>();
  return (id) => {
    const key = idKey(id);
    if (key === null) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

/** Adds a page's items the read keeps to `out`; how many it added. */
function keepItems(
  items: Record<string, unknown>[],
  opts: OffsetOptions,
  keep: (id: unknown) => boolean,
  out: Record<string, unknown>[],
  kept: Set<string>,
): number {
  const before = out.length;
  for (const item of items) {
    const id = opts.strings === true ? item.name : opts.idOf(item);
    if (!keep(id)) continue;
    out.push(item);
    const key = idKey(id);
    if (key !== null) kept.add(key);
  }
  return out.length - before;
}

/** Refuses a page before the end that moves the read on without bringing anything. */
function checkProgress(read: number, added: number, where: string): void {
  if (read === 0)
    throw shape(where, "an empty page before the end of the list");
  if (added === 0)
    throw shape(where, "a page before the end holds only items read before");
}

/** Refuses a repeated terminal page that leaves the reported total unread. */
function checkTerminalProgress(
  page: Record<string, unknown>,
  added: number,
  out: readonly Record<string, unknown>[],
  where: string,
): void {
  if (added === 0 && typeof page.total === "number" && out.length < page.total)
    throw shape(
      where,
      "a terminal page leaves items in the reported total unread",
    );
}

/** An item's key in the listing, `null` for an item that tells nothing apart. */
function itemKey(
  item: Record<string, unknown>,
  opts: OffsetOptions,
): string | null {
  return idKey(opts.strings === true ? item.name : opts.idOf(item));
}

/** The key of the last raw item on a page, `null` when it has none. */
function lastRawKey(
  items: readonly Record<string, unknown>[],
  opts: OffsetOptions,
): string | null {
  const last = items[items.length - 1];
  return last === undefined ? null : itemKey(last, opts);
}

/**
 * The first offset a page after the first should read: the read walks back
 * from the previous offset while it still finds items it has not kept, so a
 * deletion that moved more than one item onto the page already read is
 * recovered too. An item the read kept, or an addition that repeats one, stops
 * the walk; a listing that moved further than one page's worth of probes
 * fails the read rather than probing on. The probes are not charged to the
 * comment-page bound: the walk is part of reading the one page it corrects.
 */
async function resumedOffset(
  transport: JiraTransport,
  request: JiraRequest,
  opts: OffsetOptions,
  startAt: number,
  previousLast: string | null,
  kept: ReadonlySet<string>,
): Promise<number> {
  if (startAt === 0 || previousLast === null) return startAt;
  const maxProbes = opts.pageSize ?? PAGE;
  let offset = startAt;
  let probes = 0;
  while (offset > 0) {
    if (probes >= maxProbes)
      throw shape(
        opts.where,
        "the listing moved further than one page under the read",
      );
    probes++;
    const page = await transport(
      {
        ...request,
        query: { ...request.query, startAt: offset - 1, maxResults: 1 },
      },
      opts.signal,
    );
    const edge = offsetItems(page, opts)[0];
    if (edge === undefined) break;
    const key = itemKey(edge, opts);
    if (key === null || key === previousLast || kept.has(key)) break;
    offset--;
  }
  return offset;
}

/**
 * Every item of an offset-paged listing. The end is `isLast: true`, else
 * `startAt + items.length >= total`; a page with neither, an item seen on
 * an earlier page (unless `dropRepeats`), or a page before the end that is
 * empty or holds only items read before fails the read: such a page moves
 * the read on without bringing anything, as a server that ignores `startAt`
 * does, and could otherwise repeat until the deadline.
 *
 * Each page after the first walks back from its offset to the first item the
 * read has not kept: a deletion mid-read may have moved unread items onto the
 * page already read. When it finds one, the page is read once more from that
 * offset; a page is retried at most once, and the retry is then checked like
 * any other page.
 */
export async function offsetPages(
  transport: JiraTransport,
  request: JiraRequest,
  opts: OffsetOptions,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const keep = repeatFilter(opts);
  const kept = new Set<string>();
  const maxResults = opts.pageSize ?? PAGE;
  let previousLast: string | null = null;
  for (let startAt = 0; ; ) {
    admitCommentPage();
    let page = await transport(
      { ...request, query: { ...request.query, startAt, maxResults } },
      opts.signal,
    );
    let items = offsetItems(page, opts);
    const offset = await resumedOffset(
      transport,
      request,
      opts,
      startAt,
      previousLast,
      kept,
    );
    if (offset !== startAt) {
      page = await transport(
        {
          ...request,
          query: { ...request.query, startAt: offset, maxResults },
        },
        opts.signal,
      );
      items = offsetItems(page, opts);
    }
    const added = keepItems(items, opts, keep, out, kept);
    const next = offset + items.length;
    if (lastOffsetPage(page as Record<string, unknown>, next, opts.where)) {
      checkTerminalProgress(
        page as Record<string, unknown>,
        added,
        out,
        opts.where,
      );
      return out;
    }
    checkProgress(items.length, added, opts.where);
    previousLast = lastRawKey(items, opts);
    startAt = next;
  }
}
