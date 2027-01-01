// Scope: the export of what one viewer may read (`export.start` and
// `export.page`), for a token that holds `hub.export`. Each page is one short
// read under the grant as it is then. It gives way: the next reader ends it,
// and its caller asks again.
import type {
  ExportCollection,
  ExportPageRequest,
  ExportRow,
  ExportStartRequest,
} from "@jig/protocol/hub-export";
import {
  EXPORT_COLLECTIONS,
  EXPORT_LEFT_OUT,
  type LeftOut,
  MAX_EXPORT_ROWS,
  type Withheld,
} from "@jig/protocol/hub-export";
import {
  type CursorOwner,
  ownerOf,
  sameGrant,
  sameViewer,
  viewerCursors,
} from "../adapters/viewer/cursor.ts";
import {
  type Entry,
  exportRow,
  ITEM_COLLECTIONS,
  itemEntries,
} from "../adapters/viewer/export-rows.ts";
import { measurementReader } from "../adapters/viewer/measurement-reader.ts";
import { createRecoveredWorkList } from "../adapters/viewer/recovered-work-list.ts";
import type { BoundRepository } from "../adapters/viewer/work-rows.ts";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import {
  exportAccess,
  repositoriesWith,
  usageWithheld,
} from "../core/viewer/access.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { accepted, viewerValue } from "../identity/refusals.ts";
import { teamList } from "../identity/team-administration.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { SettingRow } from "../program/setting-rows.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubReply, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import { isDamagedRow } from "../storage/measurement/attempt-records.ts";
import { readerQueue } from "../storage/viewer-read.ts";
import type { FeedReads } from "./feed-reads.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface HubExportOptions {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<ViewerSessions, "verifyAccess" | "feedKey">;
  readonly repositories: readonly BoundRepository[];
  /** The bindings that an attempt's records are read against. */
  readonly roundRepositories: readonly BoundRepository[];
  readonly now: () => number;
  /** Tells the operator what a damaged row kept out of an export. */
  readonly onLeftOut: (leftOut: LeftOut) => void;
}

const PURPOSE = "hub.export";
/** Work items of one page. Each has a few rows for each of its attempts. */
const ITEMS = 40;
/** The rows of a page in bytes, which leaves room for the rest of a reply of
 * 1 MiB. */
const MAX_BYTES = 960 * 1024;
const MAX_UNLISTED = 100;
const PAGES_AT_ONCE = 2;
const PAGE_RETRY_MS = 1_000;
/** A read that gave way is worth another try as soon as the other is over. */
const GAVE_WAY_RETRY_MS = 250;
/** Each start stays in the Hub's history. The count is in memory: a restart,
 * which only the operator makes, begins it anew. */
const STARTS = 12;
const STARTS_WITHIN_MS = 3_600_000;
/** An export that takes longer says too little of one time. */
const ENDS_AFTER_MS = 3_600_000;
/** How far a clock may be set back without ending an export. */
const CLOCK_STEP_MS = 60_000;

type Step = "items" | "health" | "settings" | "teams";

interface ExportCursor {
  readonly owner: CursorOwner;
  readonly tokenId: string;
  readonly exportId: string;
  readonly startedAtMs: number;
  readonly collections: readonly ExportCollection[];
  readonly step: Step;
  /** The page of the work list, and the last row sent of it. */
  readonly list?: string;
  readonly after?: readonly [workId: string, place: number];
  /** The name of the last row sent of this step. */
  readonly past?: string;
}
type Place = Pick<ExportCursor, "step" | "list" | "after" | "past">;
type Sent = Entry["sent"];
type ItemEntry = Entry & { readonly workId: string };
interface Page {
  readonly sent: readonly Sent[];
  /** Where the step goes on, or undefined at its end. */
  readonly next?: Place;
}

const isOfItems = (collection: ExportCollection) =>
  ITEM_COLLECTIONS.some((one) => one === collection);

const stepsOf = (collections: readonly ExportCollection[]): readonly Step[] => [
  ...(collections.some(isOfItems) ? (["items"] as const) : []),
  ...(["health", "settings", "teams"] as const).filter((one) =>
    collections.includes(one),
  ),
];

/** One page at a time for a viewer, and a few for the whole Hub. */
function pageTurns() {
  const reading = new Set<string>();
  return ({ principalId }: ViewerAccess): (() => void) => {
    if (reading.has(principalId))
      throw new RequestRefusal("rate-limited", PAGE_RETRY_MS);
    if (reading.size >= PAGES_AT_ONCE)
      throw new RequestRefusal("hub-busy", PAGE_RETRY_MS);
    reading.add(principalId);
    return () => reading.delete(principalId);
  };
}

function startBudget(now: () => number) {
  const begun = new Map<string, readonly number[]>();
  return ({ principalId }: ViewerAccess): void => {
    const nowMs = now();
    for (const [viewer, times] of begun) {
      const kept = times.filter(
        // A clock that was set back must not lock anybody out until then.
        (atMs) => atMs <= nowMs && atMs + STARTS_WITHIN_MS > nowMs,
      );
      if (kept.length) begun.set(viewer, kept);
      else begun.delete(viewer);
    }
    const own = begun.get(principalId) ?? [];
    const [oldest = nowMs] = own;
    if (own.length >= STARTS)
      throw new RequestRefusal(
        "rate-limited",
        oldest + STARTS_WITHIN_MS - nowMs,
      );
    begun.set(principalId, [...own, nowMs]);
  };
}

/** As many rows as one page may have, and whether that was all of them. */
function fitting<One extends { readonly sent: Sent }>(entries: readonly One[]) {
  const fit: One[] = [];
  let bytes = 0;
  for (const one of entries) {
    bytes += Buffer.byteLength(JSON.stringify(one.sent)) + 1;
    if (fit.length === MAX_EXPORT_ROWS || (fit.length && bytes > MAX_BYTES))
      return { fit, whole: false };
    fit.push(one);
  }
  return { fit, whole: true };
}

/** The last place sent of this item, or nothing for one that was passed. */
function sentOf(workId: string, after: ExportCursor["after"]) {
  if (!after || workId > after[0]) return -1;
  return workId === after[0] ? after[1] : undefined;
}

/** What these items have, one step after another. It ends early once the page is
 * full, or at a damaged row, which can end the whole read. The next page then
 * reads what is left. */
async function readItems(
  items: readonly ViewerRowUpdate[],
  after: ExportCursor["after"],
  stepsOfItem: (
    item: ViewerRowUpdate,
    sent: number,
  ) => Iterable<readonly Entry[]>,
  turn: () => Promise<void>,
) {
  const entries: ItemEntry[] = [];
  for (const item of items) {
    const { workId } = item;
    const sent = sentOf(workId, after);
    if (sent === undefined) continue;
    for (const step of stepsOfItem(item, sent)) {
      entries.push(...step.map((one) => ({ workId, ...one })));
      if (
        entries.length > MAX_EXPORT_ROWS ||
        step.some((one) => "leftOut" in one.sent)
      )
        return { entries, readAll: false };
      await turn();
    }
  }
  return { entries, readAll: true };
}

/** Where the items go on: inside this page of the list, or at its next one. New
 * work can push items that were sent on to that next page, so the last place
 * sent goes along. */
function itemsAfter(
  { list, after }: ExportCursor,
  last: ItemEntry | undefined,
  nextCursor: string | null,
): Place | undefined {
  if (last)
    return {
      step: "items",
      ...(list === undefined ? {} : { list }),
      after: [last.workId, last.place],
    };
  return nextCursor === null
    ? undefined
    : { step: "items", list: nextCursor, ...(after ? { after } : {}) };
}

/** The damaged items that no page of the list has. The last page names them, and
 * where there are too many for it, that there are more. */
function neverListed(
  workIds: readonly string[],
  collections: readonly ExportCollection[],
): readonly Sent[] {
  const collection = collections.find(isOfItems) ?? "work";
  const named = workIds
    .slice(0, MAX_UNLISTED)
    .map((workId): Sent => ({ leftOut: { workId, collection } }));
  return workIds.length > MAX_UNLISTED
    ? [...named, { leftOut: { collection } }]
    : named;
}

/** The name that a list of settings or teams is in the order of. */
const nameOf = ({ row }: ExportRow) => String(row.name ?? row.team ?? "");

export function hubExportHandlers(
  {
    hub,
    viewers,
    repositories,
    roundRepositories,
    now,
    onLeftOut,
  }: HubExportOptions,
  { healthOf }: Pick<FeedReads, "healthOf">,
  settings: readonly SettingRow[],
): Readonly<Record<"export.start" | "export.page", HubHandler>> {
  const { recoveryEpoch } = hub.fence;
  const cursors = viewerCursors(viewers.feedKey);
  const enter = pageTurns();
  const begin = startBudget(now);
  // Two exports would end each other's read, so they take turns before it.
  const inTurn = readerQueue();
  const list = createRecoveredWorkList({
    storage: hub,
    repositories,
    cursorKey: viewers.feedKey,
    recoveryEpoch,
    now,
  });
  const givingWay: RecoveredHubStorage["readViewer"] = (
    at,
    run,
    signal,
    _givesWay,
    goesPast,
  ) => hub.readViewer(at, run, signal, true, goesPast);

  /** The viewer as the grant is now, once the Hub has proven that it still
   * decides. Called before a read and again before its answer. */
  async function current({ signal }: HubRequest, access: ViewerAccess) {
    await checkAuthority(hub, signal);
    viewerValue(viewers.verifyAccess(access));
  }

  /** The token that asks. No other session makes these calls. */
  function tokenOf({ access }: ReturnType<typeof sessionOf>): string {
    if (!("tokenId" in access) || typeof access.tokenId !== "string")
      throw new RequestRefusal("outside-scope");
    return access.tokenId;
  }

  function opened(sent: string, access: ViewerAccess, tokenId: string) {
    const found = cursors.open(PURPOSE, sent);
    const cursor = found.ok ? (found.value as ExportCursor) : undefined;
    const reader = ownerOf(access, recoveryEpoch);
    if (
      !cursor ||
      !sameViewer(cursor.owner, reader) ||
      cursor.owner.epoch !== reader.epoch ||
      cursor.tokenId !== tokenId ||
      cursor.startedAtMs > now() + CLOCK_STEP_MS ||
      cursor.startedAtMs + ENDS_AFTER_MS <= now()
    )
      throw new RequestRefusal("cursor-invalid");
    if (!sameGrant(cursor.owner, reader))
      throw new RequestRefusal("grant-changed");
    return cursor;
  }

  const answer = (
    kind: "export.start" | "export.page",
    { id }: { readonly id: string },
    { grantRevision, grantExpiresAtMs, scopeDigest }: ViewerAccess,
    value: object,
  ): HubReply => ({
    status: 200,
    message: {
      kind,
      v: 1,
      id: crypto.randomUUID(),
      replyTo: id,
      payload: {
        ...value,
        grantRevision,
        grantExpiresAtMs,
        scopeDigest,
        serverTimeMs: now(),
      },
    },
  });

  /** The next items of the work list, with their attempts. One pass gives all
   * four collections, so the Hub walks its work once for an export. */
  async function itemsPage(
    cursor: ExportCursor,
    access: ViewerAccess,
    signal: AbortSignal,
  ): Promise<Page> {
    const { collections, list: pageCursor, after } = cursor;
    let taken: Awaited<ReturnType<typeof readItems>> = {
      entries: [],
      readAll: true,
    };
    let unlisted: readonly string[] = [];
    let refused: "grant-stale" | "outside-scope" | undefined;
    const needsAttempts = collections.some(
      (one) => one !== "work" && isOfItems(one),
    );
    // The reads of measurements know a viewer's repositories, not what a token
    // was cut to.
    const shown = repositoriesWith(access, "work.read");
    const reader = measurementReader(
      access,
      roundRepositories.filter(({ repoId }) => shown.includes(repoId)),
    );
    const read = viewerValue(
      await list.inSlices(
        {
          filter: { includeRecentlyDone: true },
          sort: [{ field: "workId", direction: "asc" }],
          limit: ITEMS,
          ...(pageCursor === undefined ? {} : { pageCursor }),
        },
        access,
        givingWay,
        signal,
        false,
        async (storage, turn, items) => {
          unlisted = [...(storage.unlisted ?? [])];
          const records = needsAttempts
            ? storage.attemptRecords(reader)
            : undefined;
          if (records && "ok" in records) {
            refused = records.code;
            return;
          }
          taken = await readItems(
            items,
            after,
            (item, sent) =>
              itemEntries(
                item,
                records?.of,
                collections,
                access,
                sent,
                storage.damaged?.has(item.workId),
              ),
            turn,
          );
        },
      ),
    );
    if (refused)
      throw new RequestRefusal(
        refused === "grant-stale" ? "grant-changed" : refused,
      );
    if (
      hub.workLeftSince(read.position.serial, read.scopedRepositories) ||
      hub.feedPurgeChanged(read.position, read.repositoryIds)
    )
      throw new RequestRefusal("hub-busy", GAVE_WAY_RETRY_MS);
    const { page } = viewerValue(read.page);
    const { fit, whole } = fitting(taken.entries);
    const last = whole && taken.readAll ? undefined : fit.at(-1);
    const next = itemsAfter(cursor, last, page.nextCursor);
    const sent = fit.map((one): Sent => one.sent);
    return next
      ? { sent, next }
      : { sent: [...sent, ...neverListed(unlisted, collections)] };
  }

  function rowsOf(step: Exclude<Step, "items">, access: ViewerAccess) {
    switch (step) {
      case "health":
        // What the Hub keeps for the page of the uncut access is not this one's.
        return [
          exportRow(
            "health",
            healthOf({
              ...access,
              scopeDigest: `export:${access.scopeDigest}`,
            }),
          ),
        ];
      case "settings":
        return settings.map((one) => exportRow("settings", one));
      case "teams":
        return teamList(hub).map((one) => exportRow("teams", one));
    }
  }

  function listPage(
    step: Exclude<Step, "items">,
    { past }: ExportCursor,
    access: ViewerAccess,
  ): Page {
    let rows: readonly ExportRow[];
    try {
      rows = rowsOf(step, access);
    } catch (error) {
      if (!isDamagedRow(error)) throw error;
      return { sent: [{ leftOut: { collection: step } }] };
    }
    const { fit, whole } = fitting(
      rows
        .filter((row) => past === undefined || nameOf(row) > past)
        .map((row) => ({ sent: { row } })),
    );
    const last = fit.at(-1);
    return {
      sent: fit.map((one) => one.sent),
      ...(whole || !last
        ? {}
        : { next: { step, past: nameOf(last.sent.row) } }),
    };
  }

  async function pageOf(
    cursor: ExportCursor,
    viewer: ViewerAccess,
    signal: AbortSignal,
  ): Promise<Page> {
    // The four collections of an item are read together. Its rows of usage are
    // decided one by one.
    const access = exportAccess(
      viewer,
      cursor.step === "items" ? "work" : cursor.step,
    );
    if (!access) throw new RequestRefusal("outside-scope");
    if (cursor.step !== "items") return listPage(cursor.step, cursor, access);
    const leave = await inTurn(signal);
    try {
      return await itemsPage(cursor, access, signal);
    } catch (error) {
      // Another reader came, and this one gave way to it.
      if (
        !signal.aborted &&
        error instanceof DOMException &&
        error.name === "AbortError"
      )
        throw new RequestRefusal("hub-busy", GAVE_WAY_RETRY_MS);
      throw error;
    } finally {
      leave();
    }
  }

  return {
    async "export.start"(request) {
      const session = sessionOf(request);
      const { access } = session;
      const tokenId = tokenOf(session);
      const message = request.message as ExportStartRequest;
      await current(request, access);
      const asked = message.payload.collections;
      const collections = EXPORT_COLLECTIONS.filter((one) =>
        asked ? asked.includes(one) : exportAccess(access, one),
      );
      const [step] = stepsOf(collections);
      if (!step || !collections.every((one) => exportAccess(access, one)))
        throw new RequestRefusal("outside-scope");
      const repositories =
        !asked || asked.includes("usage") ? usageWithheld(access) : [];
      const leave = enter(access);
      try {
        begin(access);
        const exportId = crypto.randomUUID();
        const { principalId } = access;
        accepted(
          await hub.recordExport({
            exportId,
            principalId,
            tokenId,
            collections,
          }),
        );
        await current(request, access);
        const first: ExportCursor = {
          owner: ownerOf(access, recoveryEpoch),
          tokenId,
          exportId,
          startedAtMs: now(),
          collections,
          step,
        };
        return answer("export.start", message, access, {
          exportId,
          collections,
          leftOut: EXPORT_LEFT_OUT,
          ...(repositories.length
            ? {
                withheld: [
                  { collection: "usage", needs: "health.read", repositories },
                ] satisfies Withheld[],
              }
            : {}),
          nextCursor: cursors.seal(PURPOSE, first),
        });
      } finally {
        leave();
      }
    },

    async "export.page"(request) {
      const session = sessionOf(request);
      const { access } = session;
      const tokenId = tokenOf(session);
      const message = request.message as ExportPageRequest;
      const leave = enter(access);
      try {
        await current(request, access);
        const cursor = opened(message.payload.cursor, access, tokenId);
        const { sent, next } = await pageOf(cursor, access, request.signal);
        await current(request, access);
        const leftOut = sent.flatMap((one) =>
          "leftOut" in one ? [one.leftOut] : [],
        );
        leftOut.forEach(onLeftOut);
        const steps = stepsOf(cursor.collections);
        const following = steps[steps.indexOf(cursor.step) + 1];
        const place = next ?? (following && { step: following });
        const { owner, exportId, startedAtMs, collections } = cursor;
        return answer("export.page", message, access, {
          exportId,
          rows: sent.flatMap((one) => ("row" in one ? [one.row] : [])),
          leftOut,
          nextCursor: place
            ? cursors.seal(PURPOSE, {
                owner,
                tokenId,
                exportId,
                startedAtMs,
                collections,
                ...place,
              } satisfies ExportCursor)
            : null,
        });
      } finally {
        leave();
      }
    },
  };
}
