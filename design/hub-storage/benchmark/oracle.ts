// Independent correctness check. It replays the merged journal of committed
// changes with a pure model written here and never reads the store or its
// SQL: every page and feed batch is judged against the state at its pinned
// work sequence. Faults are named by kind.
import { isDeepStrictEqual } from "node:util";
import { isRecord, isString } from "../../../plugin/shared/guards.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { View } from "./layouts.ts";
import {
  type ItemState,
  allItems,
  authorOf,
  baseMs,
  dependentIssues,
  labelsOf,
  linkedPulls,
  mergeableOf,
  pageSize,
  profile,
  pullId,
  pullRepo,
  readiness,
  repoSlug,
  sha40,
  titleOf,
  viewerScope,
} from "./workload.ts";

export type FaultKind =
  | "stale"
  | "duplicated"
  | "unauthorized"
  | "newer"
  | "missing"
  | "wrong-order"
  | "wrong-total"
  | "wrong-body"
  | "after-narrowing"
  | "after-purge"
  | "feed-incomplete"
  | "feed-unexpected"
  | "double-winner"
  | "no-winner"
  | "no-coverage"
  | "sequence-gap";

export class OracleFault extends Error {
  readonly kind: FaultKind;
  constructor(kind: FaultKind, detail: string) {
    super(`FAULT ${kind}: ${detail}`);
    this.name = "OracleFault";
    this.kind = kind;
  }
}

/** Times bracket a commit or a read: `from` before it started, `to` after it ended. */
interface Window {
  readonly from: number;
  readonly to: number;
}
export interface PageEvent {
  readonly k: "page";
  readonly viewer: number;
  readonly view: View;
  readonly part: 1 | 2;
  /** Pairs the two pages of one snapshot. */
  readonly snapshot: number;
  readonly position: number;
  readonly grantRev: number;
  readonly window: Window;
  readonly emitted: boolean;
  readonly reason?: string;
  readonly rows: readonly { id: string; body: unknown }[];
  readonly total: number;
}
export interface FeedEvent {
  readonly k: "feed";
  readonly viewer: number;
  readonly from: number;
  readonly to: number;
  readonly grantRev: number;
  readonly window: Window;
  readonly deltas: readonly { seq: number; id: string; body: unknown }[];
}
export type JournalEvent =
  | { readonly k: "seed"; readonly seq: number }
  | { readonly k: "item"; readonly seq: number; readonly item: ItemState }
  | { readonly k: "claim"; readonly seq: number; readonly id: string }
  | { readonly k: "offer"; readonly seq: number }
  | {
      readonly k: "grant";
      readonly viewer: number;
      readonly rev: number;
      readonly repos: number[];
      readonly seq: number;
      readonly record: Window;
      readonly apply: Window;
    }
  | {
      readonly k: "purge";
      readonly seq: number;
      readonly id: string;
      readonly window: Window;
    }
  | {
      readonly k: "contend";
      readonly round: number;
      readonly id: string;
      readonly outcome: "won" | "lost" | "gave-up";
    }
  | PageEvent
  | FeedEvent;

type Scope = ReadonlySet<number>;

/** The model's state at one work sequence. */
interface World {
  items: Map<string, ItemState>;
  running: Set<string>;
  purged: Set<string>;
}

function initialWorld(): World {
  return {
    items: new Map(allItems().map((i) => [i.id, { ...i }])),
    running: new Set(),
    purged: new Set(),
  };
}

function applyEvent(world: World, event: JournalEvent) {
  if (event.k === "item") world.items.set(event.item.id, { ...event.item });
  else if (event.k === "claim") world.running.add(event.id);
  else if (event.k === "purge") world.purged.add(event.id);
}

function pullSummary(world: World, n: number) {
  const p = world.items.get(pullId(n));
  if (!p) throw new Defect(`unknown pull ${n}`);
  const repoId = repoSlug(pullRepo(n));
  return {
    forgeId: "fg",
    repoId,
    pullId: p.id,
    prNumber: n + 1,
    headSha: sha40(`head-${p.id}`),
    baseSha: sha40(`base-${p.id}`),
    baseRef: "main",
    evidenceRevision: p.rev,
    title: titleOf("Pull", p.id),
    url: `https://forge.example.test/${repoId}/pull/${n + 1}`,
    state: p.draft ? "draft" : "open",
    author: authorOf(n),
    mergeableState: mergeableOf(p),
    commentCount: n % 9,
    linkSource: "tracker",
  };
}

/** The row body a viewer with `scope` must see for an item. */
function expectedBody(
  world: World,
  id: string,
  scope: Scope,
): Record<string, unknown> {
  const item = world.items.get(id);
  if (!item) throw new Defect(`unknown item ${id}`);
  const repoId = repoSlug(item.repo);
  const common = {
    workId: id,
    repoId,
    evidenceRevision: item.rev,
    updatedAtMs: baseMs + item.rev,
  };
  if (item.kind === "issue") {
    const running = world.running.has(id);
    return {
      ...common,
      issueKey: id,
      title: titleOf("Issue", id),
      url: `https://tracker.example.test/${repoId}/issues/${id}`,
      state: running ? "running" : "queued",
      workflowState: running ? "in-progress" : "queued",
      priority: item.priority,
      issueLabels: labelsOf(item),
      linkedPulls: linkedPulls(item.n)
        .toSorted((a, b) => a - b)
        .filter((n) => scope.has(pullRepo(n)))
        .map((n) => pullSummary(world, n)),
    };
  }
  const rank = readiness(mergeableOf(item), item.unresolved);
  return {
    ...common,
    prNumber: item.n + 1,
    title: titleOf("Pull", id),
    url: `https://forge.example.test/${repoId}/pull/${item.n + 1}`,
    state: rank === 0 ? "ready-to-merge" : rank === 1 ? "checking" : "blocked",
    author: authorOf(item.n),
    mergeableState: mergeableOf(item),
    unresolvedThreadCount: item.unresolved,
    commentCount: item.n % 9,
    additions: 10 + (item.n % 90),
    deletions: item.n % 40,
    changedFiles: 1 + (item.n % 12),
    mergeTarget: {
      forgeId: "fg",
      repoId,
      pullId: id,
      prNumber: item.n + 1,
      headSha: sha40(`head-${id}`),
      baseSha: sha40(`base-${id}`),
      baseRef: "main",
      evidenceRevision: item.rev,
    },
  };
}

/** Ids in a viewer's list for a view, in page order, at the world's state. */
function expectedList(
  world: World,
  view: View,
  scope: Scope,
): { tuple: string; id: string }[] {
  const rows: { tuple: string; id: string }[] = [];
  for (const item of world.items.values()) {
    if (world.purged.has(item.id) || !scope.has(item.repo)) continue;
    if (view === "work" && item.kind === "issue")
      rows.push({ tuple: String(item.priority), id: item.id });
    if (view === "merge" && item.kind === "pull" && !item.draft)
      rows.push({
        tuple: String(readiness(mergeableOf(item), item.unresolved)),
        id: item.id,
      });
  }
  return rows.toSorted((a, b) =>
    a.tuple === b.tuple ? (a.id < b.id ? -1 : 1) : a.tuple < b.tuple ? -1 : 1,
  );
}

/** Grants of one viewer by revision: the scope each revision names. */
class Grants {
  private readonly revisions = new Map<string, Set<number>>();
  private readonly effective: { viewer: number; rev: number; seq: number }[] =
    [];
  private readonly events: Extract<JournalEvent, { k: "grant" }>[] = [];

  constructor(events: JournalEvent[]) {
    for (let v = 0; v < profile.viewers; v++)
      this.revisions.set(`${v}:1`, new Set(viewerScope(v)));
    for (const e of events) {
      if (e.k !== "grant") continue;
      this.revisions.set(`${e.viewer}:${e.rev}`, new Set(e.repos));
      this.effective.push({ viewer: e.viewer, rev: e.rev, seq: e.seq });
      this.events.push(e);
    }
  }
  scope(viewer: number, rev: number): Scope {
    const scope = this.revisions.get(`${viewer}:${rev}`);
    if (!scope)
      throw new OracleFault(
        "unauthorized",
        `viewer ${viewer} used unknown grant revision ${rev}`,
      );
    return scope;
  }
  /** The revision in force at a sequence. */
  revisionAt(viewer: number, seq: number): number {
    return this.effective
      .filter((g) => g.viewer === viewer && g.seq <= seq)
      .reduce((rev, g) => Math.max(rev, g.rev), 1);
  }
  /** Narrowings whose record committed definitely before `at` began. */
  committedBefore(viewer: number, at: number) {
    return this.events.filter((g) => g.viewer === viewer && g.record.to < at);
  }
}

const jsonOf = (value: unknown) =>
  typeof value === "string" ? (JSON.parse(value) as unknown) : value;

function repoOfBody(body: Record<string, unknown>): number {
  return Number(String(body.repoId).slice(3));
}

/** Names the first fault of one page's rows, in a fixed order of severity. */
function judgeRows(
  rows: PageEvent["rows"],
  expected: { tuple: string; id: string }[],
  slice: [number, number],
  world: World,
  scope: Scope,
  label: string,
) {
  const bodies = rows.map((r) => jsonOf(r.body) as Record<string, unknown>);
  for (const body of bodies) {
    if (linksOutside(body, scope))
      throw new OracleFault(
        "unauthorized",
        `${label}: row ${String(body.workId)} or its links are outside the grant`,
      );
  }
  const ids = rows.map((r) => r.id);
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id))
      throw new OracleFault("duplicated", `${label}: ${id} appears twice`);
    seen.add(id);
  }
  const want = expected.slice(slice[0], slice[1]).map((e) => e.id);
  for (const [i, id] of ids.entries())
    judgeBody(label, id, bodies[i] ?? {}, world, scope);
  if (want.some((id) => !seen.has(id)))
    throw new OracleFault(
      "missing",
      `${label}: ${want.find((id) => !seen.has(id))} is absent`,
    );
  if (!isDeepStrictEqual(ids, want))
    throw new OracleFault(
      "wrong-order",
      `${label}: rows ${ids.join(",")} expected ${want.join(",")}`,
    );
}

function judgeBody(
  label: string,
  id: string,
  body: Record<string, unknown>,
  world: World,
  scope: Scope,
) {
  if (!world.items.has(id))
    throw new OracleFault("unauthorized", `${label}: unknown row ${id}`);
  if (world.purged.has(id))
    throw new OracleFault(
      "after-purge",
      `${label}: ${id} was purged at this position`,
    );
  const want = expectedBody(world, id, scope);
  const got = Number(body.evidenceRevision);
  if (got > Number(want.evidenceRevision))
    throw new OracleFault(
      "newer",
      `${label}: ${id} carries revision ${got}, position has ${String(want.evidenceRevision)}`,
    );
  if (got < Number(want.evidenceRevision))
    throw new OracleFault(
      "stale",
      `${label}: ${id} carries revision ${got}, position has ${String(want.evidenceRevision)}`,
    );
  if (!isDeepStrictEqual(body, want))
    throw new OracleFault(
      "wrong-body",
      `${label}: ${id} differs from the model at its position`,
    );
}

/** A window that definitely started after `change` committed. */
const after = (read: Window, change: Window) => read.from > change.to;
const before = (read: Window, change: Window) => read.to < change.from;

/** A page or feed must not use a grant older than one that committed before
 * its emission began. */
function judgeGrant(e: PageEvent | FeedEvent, label: string, grants: Grants) {
  for (const g of grants.committedBefore(e.viewer, e.window.from))
    if (e.grantRev < g.rev)
      throw new OracleFault(
        "after-narrowing",
        `${label}: emitted with grant ${e.grantRev} after revision ${g.rev} committed`,
      );
}

/** An emission must not contain an item purged before it began either. */
function judgeEmission(
  e: PageEvent,
  label: string,
  grants: Grants,
  events: JournalEvent[],
) {
  judgeGrant(e, label, grants);
  for (const p of events)
    if (
      p.k === "purge" &&
      after(e.window, p.window) &&
      e.rows.some((r) => r.id === p.id)
    )
      throw new OracleFault(
        "after-purge",
        `${label}: contains ${p.id} after it was purged`,
      );
}

function judgePage(
  e: PageEvent,
  world: World,
  grants: Grants,
  events: JournalEvent[],
) {
  if (!e.emitted) return;
  const label = `viewer ${e.viewer} ${e.view} page ${e.part} at ${e.position}`;
  judgeEmission(e, label, grants, events);
  const inForce = grants.revisionAt(e.viewer, e.position);
  if (e.grantRev !== inForce)
    throw new OracleFault(
      "stale",
      `${label}: used grant ${e.grantRev}, position has ${inForce}`,
    );
  const scope = grants.scope(e.viewer, e.grantRev);
  const list = expectedList(world, e.view, scope);
  const slice: [number, number] =
    e.part === 1 ? [0, pageSize] : [pageSize, 2 * pageSize];
  judgeRows(e.rows, list, slice, world, scope, label);
  if (e.total !== list.length)
    throw new OracleFault(
      "wrong-total",
      `${label}: total ${e.total}, expected ${list.length}`,
    );
}

/** Rows touched by a change: the item and the issues that embed a pull. */
function affected(event: JournalEvent): string[] {
  if (event.k === "claim") return [event.id];
  if (event.k !== "item") return [];
  const own =
    event.item.kind === "pull"
      ? dependentIssues(event.item.n).map(
          (n) => `iss-${String(n).padStart(4, "0")}`,
        )
      : [];
  return [event.item.id, ...own];
}

type PurgeEvent = Extract<JournalEvent, { k: "purge" }>;

/** The deltas a viewer must receive for the changes in (from, to]. */
function expectedDeltas(
  e: FeedEvent,
  grants: Grants,
  events: JournalEvent[],
  worldAt: (seq: number) => World,
  maybeGone: (id: string) => boolean,
) {
  const scope = grants.scope(e.viewer, e.grantRev);
  const want = new Map<string, Record<string, unknown>>();
  for (const c of events) {
    if (c.k !== "item" && c.k !== "claim") continue;
    if (c.seq <= e.from || c.seq > e.to) continue;
    const world = worldAt(c.seq);
    for (const id of affected(c)) {
      const repo = world.items.get(id)?.repo ?? -1;
      if (!scope.has(repo) || maybeGone(id)) continue;
      want.set(`${c.seq}:${id}`, expectedBody(world, id, scope));
    }
  }
  return want;
}

function linksOutside(body: Record<string, unknown>, scope: Scope) {
  const links = (body.linkedPulls as { repoId: string }[] | undefined) ?? [];
  return (
    !scope.has(repoOfBody(body)) ||
    links.some((l) => !scope.has(repoOfBody(l as never)))
  );
}

function judgeFeed(
  e: FeedEvent,
  grants: Grants,
  events: JournalEvent[],
  worldAt: (seq: number) => World,
) {
  const label = `viewer ${e.viewer} feed (${e.from},${e.to}]`;
  const scope = grants.scope(e.viewer, e.grantRev);
  const purges = events.filter((p): p is PurgeEvent => p.k === "purge");
  const gone = (id: string) =>
    purges.some((p) => p.id === id && after(e.window, p.window));
  const maybeGone = (id: string) =>
    purges.some((p) => p.id === id && !before(e.window, p.window));
  judgeGrant(e, label, grants);
  const want = expectedDeltas(e, grants, events, worldAt, maybeGone);
  const got = new Set<string>();
  for (const d of e.deltas) {
    const key = `${d.seq}:${d.id}`;
    const body = jsonOf(d.body) as Record<string, unknown>;
    if (linksOutside(body, scope))
      throw new OracleFault(
        "unauthorized",
        `${label}: delta ${key} is outside the grant`,
      );
    if (gone(d.id))
      throw new OracleFault(
        "after-purge",
        `${label}: delta for ${d.id} after it was purged`,
      );
    const expected = want.get(key);
    if (!expected && !maybeGone(d.id))
      throw new OracleFault(
        "feed-unexpected",
        `${label}: delta ${key} matches no committed change`,
      );
    if (expected && !isDeepStrictEqual(body, expected))
      throw new OracleFault(
        "wrong-body",
        `${label}: delta ${key} differs from the model`,
      );
    got.add(key);
  }
  const lost = [...want.keys()].find((k) => !got.has(k));
  if (lost)
    throw new OracleFault(
      "feed-incomplete",
      `${label}: delta ${lost} is missing`,
    );
}

function judgeContention(events: JournalEvent[]) {
  const rounds = new Map<number, string[]>();
  for (const e of events)
    if (e.k === "contend")
      rounds.set(e.round, [...(rounds.get(e.round) ?? []), e.outcome]);
  for (const [round, outcomes] of rounds) {
    const won = outcomes.filter((o) => o === "won").length;
    if (won > 1)
      throw new OracleFault(
        "double-winner",
        `round ${round}: ${won} claims won one branch`,
      );
    if (won === 0 && !outcomes.includes("gave-up"))
      throw new OracleFault(
        "no-winner",
        `round ${round}: no claim won the branch`,
      );
  }
}

function judgeSequence(events: JournalEvent[], head: number) {
  const seed = events.find((e) => e.k === "seed");
  const seqs = events
    .filter((e) => "seq" in e && e.k !== "seed")
    .map((e) => (e as { seq: number }).seq)
    .toSorted((a, b) => a - b);
  let next = (seed?.k === "seed" ? seed.seq : 0) + 1;
  for (const seq of seqs) {
    if (seq !== next)
      throw new OracleFault(
        "sequence-gap",
        `expected work sequence ${next}, journal has ${seq}`,
      );
    next++;
  }
  if (next - 1 !== head)
    throw new OracleFault(
      "sequence-gap",
      `journal ends at ${next - 1} but the work head is ${head}`,
    );
}

/** The model at a sequence, advancing monotonically over sorted changes. */
function worldReplayer(events: JournalEvent[]) {
  const changes = events
    .filter((e) => e.k === "item" || e.k === "claim" || e.k === "purge")
    .toSorted(
      (a, b) => (a as { seq: number }).seq - (b as { seq: number }).seq,
    );
  return (seq: number): World => {
    const world = initialWorld();
    for (const c of changes)
      if ((c as { seq: number }).seq <= seq) applyEvent(world, c);
    return world;
  };
}

/** Verify a whole run. Throws an OracleFault naming the first fault. */
export function verifyJournal(events: JournalEvent[], head: number) {
  judgeSequence(events, head);
  judgeContention(events);
  const grants = new Grants(events);
  const at = worldReplayer(events);
  const cache = new Map<number, World>();
  const world = (seq: number) => {
    const hit = cache.get(seq) ?? at(seq);
    cache.set(seq, hit);
    return hit;
  };
  for (const e of events) {
    if (e.k === "page") judgePage(e, world(e.position), grants, events);
    if (e.k === "page" && e.part === 2) judgeSnapshotPair(e, events);
    if (e.k === "feed") judgeFeed(e, grants, events, world);
  }
  // The page viewer 0 built under the old grant and sent after it narrowed
  // itself must be suppressed; a later grant revision commits before the send.
  const narrowingBefore = (e: PageEvent) =>
    events.some(
      (g) =>
        g.k === "grant" &&
        g.viewer === 0 &&
        g.rev > e.grantRev &&
        g.seq > e.position &&
        g.apply.to <= e.window.from,
    );
  const oldSuppressed = events.some(
    (e) =>
      e.k === "page" &&
      !e.emitted &&
      e.reason === "grant" &&
      e.viewer === 0 &&
      e.part === 2 &&
      narrowingBefore(e),
  );
  if (!oldSuppressed)
    throw new OracleFault(
      "after-narrowing",
      "viewer 0 emitted the continuation it narrowed itself away from",
    );
}

/** What one read proves was covered, given viewer 0's newest grant revision. */
function covered(e: JournalEvent, narrowRev: number): string[] {
  if (e.k === "feed") return [`${e.viewer} feed`];
  if (e.k !== "page") return [];
  const narrowed = narrowRev > 1 && e.viewer === 0;
  if (!e.emitted)
    return narrowed &&
      e.part === 2 &&
      e.reason === "grant" &&
      e.grantRev < narrowRev
      ? ["0 old page suppressed"]
      : [];
  const page = `${e.viewer} page ${e.part}`;
  return narrowed && e.part === 1 && e.grantRev >= narrowRev
    ? [page, "0 narrowed page 1"]
    : [page];
}

/** A run that emitted nothing proves nothing: every viewer needs both pages
 * and a feed read, the narrowed viewer a page under its new grant, and the
 * continuation built before that narrowing must be suppressed. A run of three
 * seconds or more has also read viewer 0's second page under the new grant;
 * four seconds or more also has purged an item and narrowed viewer 1. */
export function verifyCoverage(events: JournalEvent[], seconds: number) {
  if (
    seconds >= 4 &&
    !(
      events.some((e) => e.k === "purge") &&
      events.some((e) => e.k === "grant" && e.viewer === 1)
    )
  )
    throw new OracleFault("no-coverage", "no purge or no concurrent narrowing");
  const narrowRev = events.reduce(
    (rev, e) =>
      e.k === "grant" && e.viewer === 0 ? Math.max(rev, e.rev) : rev,
    1,
  );
  const seen = new Set(events.flatMap((e) => covered(e, narrowRev)));
  const wanted = Array.from({ length: profile.viewers }, (_, v) => [
    `${v} page 1`,
    `${v} feed`,
    ...(v === 0
      ? [
          "0 old page suppressed",
          "0 narrowed page 1",
          ...(seconds >= 3 ? ["0 page 2"] : []),
        ]
      : [`${v} page 2`]),
  ]).flat();
  const absent = wanted.find((w) => !seen.has(w));
  if (absent)
    throw new OracleFault("no-coverage", `no covered viewer ${absent}`);
}

/** Page 2 must not repeat page 1 of the same snapshot. */
function judgeSnapshotPair(page2: PageEvent, events: JournalEvent[]) {
  const first = events.find(
    (e): e is PageEvent =>
      e.k === "page" && e.part === 1 && e.snapshot === page2.snapshot,
  );
  const ids = new Set(first?.rows.map((r) => r.id));
  const repeated = page2.rows.find((r) => ids.has(r.id));
  if (repeated)
    throw new OracleFault(
      "duplicated",
      `snapshot ${page2.snapshot}: ${repeated.id} is on both pages`,
    );
}

/** The rows a viewer must hold at a position, for the final rebuild check. */
export function expectedRows(
  events: JournalEvent[],
  viewer: number,
  view: View,
  seq: number,
) {
  const world = worldReplayer(events)(seq);
  const grant = events
    .filter(
      (e): e is Extract<JournalEvent, { k: "grant" }> =>
        e.k === "grant" && e.viewer === viewer && e.seq <= seq,
    )
    .toSorted((a, b) => b.rev - a.rev)[0];
  const scope = new Set(grant ? grant.repos : viewerScope(viewer));
  return expectedList(world, view, scope).map((e) => ({
    id: e.id,
    body: expectedBody(world, e.id, scope),
  }));
}

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isWindow = (value: unknown): value is Window =>
  isRecord(value) && isNumber(value.from) && isNumber(value.to);
const isBody = (value: unknown): boolean => isString(value) || isRecord(value);
const isRow = (value: unknown): value is { id: string; body: unknown } =>
  isRecord(value) && isString(value.id) && isBody(value.body);
const isItemState = (value: unknown): value is ItemState =>
  isRecord(value) &&
  isString(value.id) &&
  (value.kind === "issue" || value.kind === "pull") &&
  isNumber(value.n) &&
  isNumber(value.repo) &&
  isNumber(value.rev) &&
  isNumber(value.priority) &&
  isNumber(value.labelShift) &&
  isNumber(value.mergeable) &&
  isNumber(value.unresolved) &&
  typeof value.draft === "boolean";
const isPageEvent = (value: unknown): value is PageEvent =>
  isRecord(value) &&
  value.k === "page" &&
  isNumber(value.viewer) &&
  (value.view === "work" || value.view === "merge") &&
  (value.part === 1 || value.part === 2) &&
  isNumber(value.snapshot) &&
  isNumber(value.position) &&
  isNumber(value.grantRev) &&
  isWindow(value.window) &&
  typeof value.emitted === "boolean" &&
  (value.reason === undefined || isString(value.reason)) &&
  Array.isArray(value.rows) &&
  value.rows.every(isRow) &&
  isNumber(value.total);
const isFeedEvent = (value: unknown): value is FeedEvent =>
  isRecord(value) &&
  value.k === "feed" &&
  isNumber(value.viewer) &&
  isNumber(value.from) &&
  isNumber(value.to) &&
  isNumber(value.grantRev) &&
  isWindow(value.window) &&
  Array.isArray(value.deltas) &&
  value.deltas.every(
    (delta) =>
      isRecord(delta) &&
      isNumber(delta.seq) &&
      isString(delta.id) &&
      isBody(delta.body),
  );

const isGrantEvent = (value: Record<string, unknown>): boolean =>
  isNumber(value.viewer) &&
  isNumber(value.rev) &&
  Array.isArray(value.repos) &&
  value.repos.every(isNumber) &&
  isNumber(value.seq) &&
  isWindow(value.record) &&
  isWindow(value.apply);
const isPurgeEvent = (value: Record<string, unknown>): boolean =>
  isNumber(value.seq) && isString(value.id) && isWindow(value.window);
const isContendEvent = (value: Record<string, unknown>): boolean =>
  isNumber(value.round) &&
  isString(value.id) &&
  (value.outcome === "won" ||
    value.outcome === "lost" ||
    value.outcome === "gave-up");
const isItemEvent = (value: Record<string, unknown>): boolean =>
  isNumber(value.seq) && isItemState(value.item);
const isClaimEvent = (value: Record<string, unknown>): boolean =>
  isNumber(value.seq) && isString(value.id);
const isSeedEvent = (value: Record<string, unknown>): boolean =>
  isNumber(value.seq);

const EVENT_GUARDS: Record<
  string,
  (value: Record<string, unknown>) => boolean
> = {
  seed: isSeedEvent,
  offer: isSeedEvent,
  item: isItemEvent,
  claim: isClaimEvent,
  grant: isGrantEvent,
  purge: isPurgeEvent,
  contend: isContendEvent,
  page: isPageEvent,
  feed: isFeedEvent,
};

/** A journal line, narrowed to the event union the oracle replays. */
export function isJournalEvent(value: unknown): value is JournalEvent {
  if (!isRecord(value)) return false;
  if (!isString(value.k) || !Object.hasOwn(EVENT_GUARDS, value.k)) return false;
  const guard = EVENT_GUARDS[value.k];
  return guard?.(value) === true;
}
