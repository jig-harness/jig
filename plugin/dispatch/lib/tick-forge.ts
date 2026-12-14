import type { PickupArms } from "./pickup-arms.ts";
/**
 * The forge's part of a repository's tick: the open pull requests (with
 * their labels where the repository turns dispatch labels on), read with
 * their comments in the repository's query (`forge-batch.ts`) or, where it
 * did not read, listed on their own, and their ledgers; and the merges
 * (listed on the forge, or where the tick's reads answer them otherwise,
 * `ForgeReads.merged`, there) with their follow-up markers, read through
 * the shared records (`shared/records/shared.ts`). Every pull request's
 * comments are read once for the tick and shared between its ledger, its
 * park answers and its claims (`tick-comments.ts`); a merge whose
 * `updatedAt` has not moved since the markers were last read is not read
 * again (`merge-reads.ts`), and the comments of the merges that are read
 * are read in one query where there are several. Under
 * `only_labeled`, a pull request that carries no label of the set is never
 * read for a ledger, and a merge that carries none wants no follow-up; the
 * scope itself is decided once, by `decideScope`.
 *
 * A read a failed call stopped carries the call's failure class; when the
 * class clears by waiting, the record names the last reading a tick took
 * whole, with its age (`read-failures.ts`).
 *
 * In a tick its launcher bounds, a listing the tick's bound ended before it
 * began is not started: the pull requests are then unread, as when the
 * listing fails, and the comment listings the tick's reads refuse
 * (`tick-reads.ts`) read as failed listings.
 */
import type { TickReads } from "./tick-reads.ts";
import type { SharedRecords } from "../../shared/records/shared.ts";
import { adoptionNote, adoptionOf } from "./adopt.ts";
import { readMarkers } from "./followup-marker.ts";
import { readReleases } from "./followup-releases.ts";
import {
  type LabelRead,
  listedOpen,
  type ListedPr,
  mergedSince,
  openPullRequests,
} from "./forge.ts";
import { carriesSet, type LabelConfig } from "./labels.ts";
import {
  type FreshMergeRead,
  keptMarkers,
  readMergeReads,
  writeMergeReads,
} from "./merge-reads.ts";
import { readDrives } from "./sources/ledgers.ts";
import { forgetClosedParkThreads } from "./sources/park-threads.ts";
import type { Pool } from "./pool.ts";
import type { TickComments } from "./tick-comments.ts";
import type { PrLinkText } from "./work-links.ts";
import { heldRead, type TickBound } from "./sources/bounded.ts";
import { PAGE } from "./forge-batch.ts";
import type { CommentsOutcome, RepositoryOutcome } from "./tick-reads.ts";
import { failureText } from "./text.ts";
import { clearsByWaiting } from "../../shared/outbound/failure.ts";
import {
  keepForgeReading,
  lastForgeReading,
  readFailureOf,
} from "./read-failures.ts";
import { ok, type Failure, type Outcome } from "../../shared/outcome.ts";
import { type FollowupWindow, followupWindow } from "./followup-window.ts";
import type {
  DispatchSection,
  MarkedPr,
  MergedPr,
  RepoReport,
  RepoTarget,
} from "./types.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";

/** What the forge gave one repository's tick. */
export interface ForgeRead {
  /** Whether the pull requests read in full. */
  ok: boolean;
  /** Whether the open listing itself read, even when a later follow-up read did not. */
  openReadable: boolean;
  open: ListedPr[];
  /** The open pull requests read for a ledger: under `only_labeled`, the labelled ones. */
  read: Set<number>;
  /** Whether `only_labeled` limits what is done: a pull request outside `inScope`, or in `disputed`, then receives no write. */
  scoped: boolean;
  /** Under `only_labeled`, the pull requests in scope this tick: the only ones anything is done on, whatever a launch record says. */
  inScope: Set<number>;
  /** Under `only_labeled`, the pull requests whose scope this tick's listings disagree on: unplaced, nothing done or written on them. */
  disputed: Set<number>;
  /** When each pull request was created, from every observation of it, in scope or not: pickup bookkeeping reads it. */
  created: Map<number, string>;
  drives: Awaited<ReturnType<typeof readDrives>>;
  merged: MarkedPr[];
  /** Under `only_labeled`, the merges the tick listed that carry no label of the set. */
  mergedOutOfScope?: number[];
  login: string | null;
  /** What links each open pull request to its items (`work-links.ts`), where the repository's query read them all; absent when it did not. */
  linkTexts?: PrLinkText[];
  /**
   * Each open pull request's unresolved review threads, by number, where the
   * hub's copy served the open listing whole and current: the thread samples
   * and serialization's thread counts read them here, not on the forge.
   * Absent on a forge part the forge answered.
   */
  threadsHeld?: ReadonlyMap<number, number>;
  /**
   * Each open pull request's changed files, by number, where the hub's copy
   * listed them in full at the head it served: serialization reads them
   * here, not on the forge. Absent on a forge part the forge answered.
   */
  filesHeld?: ReadonlyMap<number, string[]>;
}

/** What the forge's part of a tick reads through beside the forge itself: the repository's query, the tick's comment listings, the login read once per repository per tick, and the pool its listings run through. */
export interface ForgeReads {
  baseHead?: TickReads["baseHead"];
  /** The unresolved review threads of each open pull request the hub's copy served whole and current (`ForgeRead.threadsHeld`). */
  threadsHeld?: ReadonlyMap<number, number>;
  /** The changed files of each open pull request the hub's copy served at its head (`ForgeRead.filesHeld`). */
  filesHeld?: ReadonlyMap<number, string[]>;
  repository(path: string): Promise<RepositoryOutcome>;
  /**
   * The open pull requests listed on their own, where something other than
   * the forge answers that listing (the hub's fallback with a wake's pulls
   * added, `hub-forge.ts`); absent, they are listed on the forge.
   */
  openPulls?: (
    slug: string,
    read: LabelRead,
  ) => Promise<Outcome<ListedPr[], "unreadable">>;
  pullRequestComments(
    slug: string,
    prs: readonly number[],
  ): Promise<CommentsOutcome>;
  comments: TickComments;
  login(repo?: string): Promise<string | null>;
  pool: Pool;
  /** The tick's bound, which no listing starts after; absent for a tick no launcher bounds. */
  bound?: TickBound;
  /**
   * The pull requests merged since the follow-up window's start, where
   * something other than the forge's merged listing answers them (the hub's
   * copy, `hub-forge.ts`); absent, they are listed on the forge.
   */
  merged?: (
    window: FollowupWindow,
    read: MergedRead,
  ) => Promise<Outcome<MergedPr[], "unreadable">>;
}

/**
 * Ask for the comments of every pull request in `prs` at once, so they are
 * read side by side within the pool while the readers that follow take each
 * in turn. A listing's failure is the answer its reader gets.
 */
function prefetch(
  comments: TickComments,
  slug: string,
  prs: readonly { number: number }[],
): void {
  for (const p of prs)
    (comments.prefetch ?? comments.read)(slug, p.number).catch(() => undefined);
}

/** Whether the listing asks where each head lives: for pickup arms, served assignment, and the adoption of a trusted bot's pull request. */
export function readsHeadRepository(
  section: DispatchSection,
  pickupArms: PickupArms | undefined,
): boolean {
  return (
    (pickupArms?.size ?? 0) > 0 ||
    (section.adopt.servedAuthors?.length ?? 0) > 0 ||
    (section.adopt.enabled && (section.adopt.trusted?.length ?? 0) > 0)
  );
}

/**
 * The open pull requests listed on their own, after the repository query
 * failed: through the tick's own listing reader where one is given (the hub's
 * fallback with a wake's pulls added, `hub-forge.ts`), else on the forge.
 */
function listOpenPulls(
  reads: ForgeReads,
  repo: RepoTarget,
  read: LabelRead,
): Promise<Outcome<ListedPr[], "unreadable">> {
  if (reads.openPulls !== undefined) return reads.openPulls(repo.slug, read);
  return reads.pool.run(() =>
    heldRead(reads.bound, "the pull requests were listed", () =>
      openPullRequests(repo.slug, read),
    ),
  );
}

/** The forge's part of a repository's tick; `shared` opens the shared records as the login the forge names. */
export async function readForge(
  repo: RepoTarget,
  report: RepoReport,
  section: DispatchSection,
  labels: LabelConfig | null,
  nowMs: number,
  shared: (login: string | null) => SharedRecords,
  reads: ForgeReads,
  pickupArms?: PickupArms,
): Promise<ForgeRead> {
  const read = {
    labels: labels !== null,
    headRepository: readsHeadRepository(section, pickupArms),
  };
  const managed = <T extends { labels?: string[] }>(prs: T[]): T[] =>
    labels?.onlyLabeled === true
      ? prs.filter((p) => carriesSet(labels, p.labels ?? []))
      : prs;
  const out: ForgeRead = {
    ok: false,
    openReadable: false,
    open: [],
    read: new Set(),
    scoped: labels?.onlyLabeled === true,
    inScope: new Set(),
    disputed: new Set(),
    created: new Map(),
    drives: [],
    merged: [],
    login: null,
  };
  const remember = (prs: readonly { number: number; createdAt?: string }[]) => {
    for (const p of prs)
      if (p.createdAt !== undefined) out.created.set(p.number, p.createdAt);
  };
  const unread = (reason: string, cause?: Failure) => {
    const failure = cause === undefined ? undefined : readFailureOf(cause);
    const waits = failure !== undefined && clearsByWaiting(failure.class);
    report.records.push({
      record: "forge",
      source: `gh ${repo.slug}`,
      ok: false,
      detail: `the pull requests cannot be read: ${reason}${waits ? lastForgeReading(repo.path, nowMs) : ""}`,
      ...(failure === undefined ? {} : { failure }),
    });
    out.drives = [];
    out.merged = [];
    out.inScope = new Set();
    out.disputed = new Set();
  };
  try {
    const [queried, login] = await Promise.all([
      reads.repository(repo.path),
      reads.login(repo.slug),
    ]);
    // The tick's query of the repository, else the pull request listing on its own.
    const open = queried.ok
      ? listedOpen(queried.value.open, read)
      : await listOpenPulls(reads, repo, read);
    if (!open.ok) {
      unread(
        queried.ok
          ? open.failure.reason
          : `${open.failure.reason}; the repository query did not read either: ${queried.failure.reason}`,
        open.failure,
      );
      return out;
    }
    out.open = open.value;
    out.openReadable = true;
    const texts = queried.ok ? queried.value.open.map(linkText) : [null];
    if (texts.every((t): t is PrLinkText => t !== null)) out.linkTexts = texts;
    remember(out.open);
    out.login = login;
    const toRead = managed(out.open);
    prefetch(reads.comments, repo.slug, toRead);
    const unlabeled = out.open.length - toRead.length;
    const adoption = adoptionOf(section, out.login);
    const readHead = reads.baseHead?.(repo.slug, repo.path);
    out.drives = await readDrives(
      repo.slug,
      out.login,
      toRead,
      nowMs,
      labels,
      adoption,
      {
        comments: (pr) => reads.comments.read(repo.slug, pr),
        admit: (read) => reads.pool.run(read),
        bound: reads.bound,
        pickupArms,
        baseHead:
          readHead === undefined
            ? undefined
            : (branch) =>
                branch === repo.defaultBranch && repo.defaultHead !== undefined
                  ? Promise.resolve({ oid: repo.defaultHead })
                  : readHead(branch),
        reviewer: {
          cwd: repo.path,
          ...(section.reviewerFailures === undefined
            ? {}
            : { policy: section.reviewerFailures }),
        },
      },
    );
    forgetClosedParkThreads(
      repo.slug,
      out.open.map((p) => p.number),
    );
    const window = followupWindow(
      repo.slug,
      report.followupSince as string,
      nowMs,
    );
    out.read = new Set(toRead.map((p) => p.number));
    const observedMs = currentMs();
    const merges =
      section.followupCommand === null
        ? null
        : await listMerges(reads, repo.slug, window, read);
    if (merges !== null && !merges.ok) {
      unread(merges.failure.reason, merges.failure);
      return out;
    }
    const listed = merges === null ? [] : merges.value;
    remember(listed);
    const labelled = managed(listed);
    out.mergedOutOfScope = listed
      .filter((p) => !labelled.includes(p))
      .map((p) => p.number);
    const marked = await withMarkers(
      shared(out.login),
      repo.slug,
      labelled,
      nowMs,
      out.login,
      (pr) => {
        const began = reads.comments.startedAt(repo.slug, pr);
        return began !== null && began >= observedMs;
      },
      (prs) => reads.pullRequestComments(repo.slug, prs),
    );
    out.merged = marked.merged;
    if (labels?.onlyLabeled === true)
      decideScope(out, report, labels, [out.open, listed]);
    out.ok = true;
    const detail = `${out.open.length} open pull request(s)${queryNote(queried)}, ${out.drives.length} with a drive ledger${labelNote(labels, unlabeled)}${adoptionNote(adoption, out.drives)}; ${
      section.followupCommand === null
        ? "no dispatch.followup_command, and the follow-up stage is off on this host: no follow-ups"
        : `${mergedNote(out.merged, window)} (${marked.kept} unchanged since a tick read their markers, not read again${commentsNote(marked.queried)})`
    }`;
    report.records.push({
      record: "forge",
      source: `gh ${repo.slug}`,
      ok: true,
      detail,
    });
    keepForgeReading(repo.path, detail, nowMs);
  } catch (error) {
    unread(failureText(error), {
      code: "thrown",
      reason: failureText(error),
      cause: error,
    });
  }
  return out;
}

/** What a merged listing reads beside each pull request: its labels and description, where the repository turns dispatch labels on. */
export type MergedRead = Parameters<typeof mergedSince>[2];

/** The merges `window` looks at, as the tick's reads answer them (`ForgeReads.merged`), else listed on the forge. */
function listMerges(
  reads: ForgeReads,
  slug: string,
  window: FollowupWindow,
  read: MergedRead,
) {
  if (reads.merged !== undefined) return reads.merged(window, read);
  return listedInWindow(reads, slug, window, read);
}

/** The merges `window` looks at, listed on the forge: those since its start, and the owed ones from before it. */
async function listedInWindow(
  reads: Pick<ForgeReads, "pool" | "bound">,
  slug: string,
  window: FollowupWindow,
  read: MergedRead,
): Promise<Outcome<MergedPr[], "unreadable">> {
  const [listed, owed] = await Promise.all([
    reads.pool.run(() =>
      heldRead(reads.bound, "the merged pull requests were listed", () =>
        mergedSince(slug, window.start, read),
      ),
    ),
    listOwed(reads, slug, window, read),
  ]);
  if (!listed.ok) return listed;
  if (!owed.ok) return owed;
  return ok(
    [...listed.value, ...owed.value].sort((a, b) => a.number - b.number),
  );
}

/**
 * The merges `window` owes from before its start, listed a merge day at a
 * time: a listing holds at most the forge's result cap, which one listing
 * across every day since the oldest owed merge could pass.
 */
export async function listOwed(
  reads: Pick<ForgeReads, "pool" | "bound">,
  slug: string,
  window: FollowupWindow,
  read: MergedRead,
): Promise<Outcome<MergedPr[], "unreadable">> {
  const days = new Set(
    [...window.owed.values()].map((at) => isoFromMs(parseMs(at)).slice(0, 10)),
  );
  const listings = await Promise.all(
    [...days].map((day) => {
      const from = `${day}T00:00:00.000Z`;
      return reads.pool.run(() =>
        heldRead(reads.bound, "the owed merged pull requests were listed", () =>
          mergedSince(slug, from, read, isoFromMs(parseMs(from) + DAY_MS)),
        ),
      );
    }),
  );
  const owed: MergedPr[] = [];
  for (const listed of listings) {
    if (!listed.ok) return listed;
    owed.push(...listed.value.filter((pr) => window.owed.has(pr.number)));
  }
  return ok(owed);
}

/** What the query read of one open pull request that links it to its items. */
function linkText(raw: unknown): PrLinkText | null {
  const p = (raw ?? {}) as Record<string, unknown>;
  if (typeof p.number !== "number") return null;
  return {
    number: p.number,
    url: typeof p.url === "string" ? p.url : "",
    headRefName: typeof p.headRefName === "string" ? p.headRefName : "",
    body: typeof p.body === "string" ? p.body : "",
    ...(typeof p.isCrossRepository === "boolean"
      ? { crossRepository: p.isCrossRepository }
      : {}),
    closing: Array.isArray(p.closing)
      ? (p.closing as Exclude<PrLinkText["closing"], null>)
      : null,
    closingComplete: p.closingComplete === true,
  };
}

/**
 * Under `only_labeled`, the scope is decided once per tick, from the
 * listings that hold each pull request (the open one, the merged one): a
 * pull request is in scope when each of them finds a label of the set on
 * it. One they disagree on is unplaced for this tick, as any record the
 * tick cannot place: reported, no action and no label written on it, its
 * notice records kept, and read again at the next tick. A launch's fresh
 * read is the observation that launch acts on, so it decides again there.
 */
function decideScope(
  out: ForgeRead,
  report: RepoReport,
  labels: LabelConfig,
  listings: ReadonlyArray<ReadonlyArray<{ number: number; labels?: string[] }>>,
): void {
  const seen = new Map<number, Set<boolean>>();
  for (const listing of listings)
    for (const p of listing) {
      const views = seen.get(p.number) ?? new Set<boolean>();
      views.add(carriesSet(labels, p.labels ?? []));
      seen.set(p.number, views);
    }
  for (const [n, views] of seen) {
    if (views.size > 1) {
      out.disputed.add(n);
      report.unplaced.push({
        target: `PR #${n}`,
        record: "forge",
        reason:
          "the open and the merged listing disagree on whether it carries a dispatch label, so whether it is in scope cannot be told this tick",
      });
    } else if (views.has(true)) out.inScope.add(n);
  }
}

/** How the open pull requests and their comments were read: in the repository's query, and what it cost, or one by one and why. */
function queryNote(queried: RepositoryOutcome): string {
  if (!queried.ok)
    return ` (the repository query did not read, so each was read on its own: ${queried.failure.reason})`;
  const { pages, cost, overflow, pageSize, mode, source } = queried.value;
  if (source === "hub")
    return ` (from the hub's copy${pages === 0 ? "" : `; ${pages} pull request(s) the copy holds too large, in part or out of date read on their own on the forge, ${cost} point(s)`}${overflow.length === 0 ? "" : `; ${overflow.length} whose comments it does not hold, listed on their own`})`;
  const own =
    mode === "state"
      ? "; comments revalidated separately"
      : overflow.length === 0
        ? ""
        : `; ${overflow.length} with more comments than one page holds, listed on their own`;
  const sized =
    pageSize < PAGE
      ? ` ending at ${pageSize} pull requests per page, as many as the forge answers in time`
      : "";
  return ` (one repository query: ${pages} page(s)${sized}, ${cost} point(s)${own})`;
}

/** How the merges' comments were read, where a query read them. */
function commentsNote(queried: CommentsOutcome | null): string {
  if (queried === null) return "";
  if (!queried.ok)
    return `; the comments query did not read, so each was listed on its own: ${queried.failure.reason}`;
  const { pages, cost, overflow, source } = queried.value;
  const own =
    overflow.length === 0 ? "" : `, ${overflow.length} listed on their own`;
  if (source === "hub")
    return `; the others' comments from the hub's copy${own}`;
  return `; the others' comments read in one query: ${pages} page(s), ${cost} point(s)${own}`;
}

/** The owed merges from before the window's start, where there are any. */
/** How many of the merges read are since the window's start, and how many are owed ones from before it. */
function mergedNote(
  merged: readonly { mergedAt: string }[],
  window: FollowupWindow,
): string {
  const startMs = parseMs(window.start);
  const owed = merged.filter((pr) => parseMs(pr.mergedAt) < startMs).length;
  const recent = `${merged.length - owed} merged since ${window.start}`;
  return owed === 0
    ? recent
    : `${recent} and ${owed} from before it whose follow-up this host still owes`;
}

function labelNote(labels: LabelConfig | null, unlabeled: number): string {
  if (labels === null) return "";
  return labels.onlyLabeled
    ? ` (dispatch labels on, only labelled pull requests: ${unlabeled} carry no label of the set and are not read)`
    : " (dispatch labels on)";
}

/** The length of a UTC day. */
const DAY_MS = 86_400_000;

/** How many merges' markers to read make one query cheaper than a listing each. */
const QUERY_FROM = 2;

/**
 * Each merged pull request with its follow-up markers; a pull request whose
 * comments do not read carries why. The markers a tick kept of a pull
 * request whose `updatedAt` has not moved since are used as they are
 * (`merge-reads.ts`); the rest are read, and kept for the next tick.
 * `kept` counts the pull requests whose kept markers were used. Markers are
 * kept only when `after` says their comments were listed after the merged
 * listing was read: a listing the tick held from an earlier observation of
 * the pull request (the open one, another checkout's turn) may predate an
 * edit that listing's `updatedAt` already shows. Where `QUERY_FROM` or more
 * are read, their comments are read in one query first (`query`), which
 * begins after the merged listing was read; `queried` is its answer.
 */
async function withMarkers(
  shared: SharedRecords,
  slug: string,
  merged: MergedPr[],
  nowMs: number,
  login: string | null,
  after: (pr: number) => boolean,
  query: (prs: number[]) => Promise<CommentsOutcome>,
): Promise<{
  merged: MarkedPr[];
  kept: number;
  queried: CommentsOutcome | null;
}> {
  const kept = readMergeReads(slug);
  const pending = pendingReleases(
    readReleases(
      slug,
      merged.map((p) => p.number),
    ),
  );
  const fresh: FreshMergeRead[] = [];
  const out: MarkedPr[] = [];
  let reused = 0;
  const reuses = merged.map((pr) =>
    pending.has(pr.number)
      ? null
      : keptMarkers(kept.get(pr.number), pr, nowMs, login),
  );
  const toRead = merged.filter((_, i) => reuses[i] === null);
  const queried =
    toRead.length >= QUERY_FROM
      ? await query(toRead.map((p) => p.number))
      : null;
  // The markers to read are asked for at once; the pool bounds how many are in flight.
  const reading = merged.map((pr, i) => {
    if (reuses[i] !== null) return null;
    const read = readMarkers(shared, slug, pr.number);
    // Awaited in order below: one that fails first is not left unhandled meanwhile.
    read.catch(() => undefined);
    return read;
  });
  for (const [i, pr] of merged.entries()) {
    const reuse = reuses[i] ?? null;
    if (reuse !== null) {
      out.push({ ...pr, markers: reuse });
      reused += 1;
      continue;
    }
    const markers = await (reading[i] as ReturnType<typeof readMarkers>);
    out.push({ ...pr, markers });
    if (
      pr.updatedAt !== undefined &&
      !("unreadable" in markers) &&
      after(pr.number)
    )
      fresh.push({ pr: pr.number, updatedAt: pr.updatedAt, markers });
  }
  writeMergeReads(
    slug,
    fresh,
    merged.map((p) => p.number),
    nowMs,
    login,
  );
  return { merged: out, kept: reused, queried };
}

/** The pull requests whose stale-claim release is still pending: their completion needs a fresh listing. */
function pendingReleases(
  releases: ReadonlyMap<number, { releasedAt: string | null }>,
): Set<number> {
  return new Set(
    [...releases].filter(([, r]) => r.releasedAt === null).map(([pr]) => pr),
  );
}
