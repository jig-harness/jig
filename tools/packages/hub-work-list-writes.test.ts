// Scope: the pages of `work.list` while sources are written at the rate of the
// Team profile (design/hub-storage/benchmark/README.md): 300 issues, 200 pull
// requests and 20 changes a second. A model that knows only the writes says
// what each page has to hold: which items, in which order, at which revision.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type {
  WorkListReply,
  WorkListRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { asAlice, ask, frame } from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  keepPull,
  openWork,
  PULL,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

const CHANGES_PER_SECOND = 20;
const CHANGES = 100;
/** Of the changes, this many have to begin while a page is being answered.
 * A slow machine takes longer over them; it does not get fewer. */
const LEAST_CHANGES_DURING_PAGES = CHANGES / 2;
const LIMIT = 50;

interface Item {
  readonly workId: string;
  readonly kind: "issue" | "pull";
  readonly number: number;
  readonly visible: boolean;
  readonly open: boolean;
  readonly priority: number | null;
  readonly title: string;
  /** Which decision of its source partition last told of it, as the Hub reads
   * the item alone. */
  readonly revision: number;
  readonly updatedAtMs: number;
}
type State = ReadonlyMap<string, Item>;
type Sort = NonNullable<WorkListRequest["payload"]["sort"]>;
type Page = WorkListReply["payload"];

const SORTS: readonly Sort[] = [
  [{ field: "priority", direction: "asc" }],
  [{ field: "updatedAtMs", direction: "desc" }],
];

const shown = ({ workId, title, revision, updatedAtMs }: Item) => ({
  workId,
  title,
  evidenceRevision: revision,
  updatedAtMs,
});

/** The order the contract gives: the term asked for, what a row does not say
 * last, and the work ID between equals. */
function before(a: Item, b: Item, [term]: Sort): number {
  const field = term?.field as "priority" | "updatedAtMs";
  const [left, right] = [a[field], b[field]];
  if (left !== right) {
    if (left === null) return 1;
    if (right === null) return -1;
    return term?.direction === "desc" ? right - left : left - right;
  }
  if (a.workId === b.workId) return 0;
  return a.workId < b.workId ? -1 : 1;
}

/** The page after `last` in this state, computed without the Hub. */
function pageOf(state: State, sort: Sort, last: Item | undefined) {
  const all = [...state.values()]
    .filter(({ open, visible }) => open && visible)
    .sort((a, b) => before(a, b, sort));
  const rest = last ? all.filter((item) => before(item, last, sort) > 0) : all;
  return {
    items: rest.slice(0, LIMIT).map(shown),
    hasMore: rest.length > LIMIT,
    totalEstimate: all.length,
  };
}

test("each page of work.list is one state of the sources while they change 20 times a second", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const state = new Map<string, Item>();
  /** The last decision each source partition told of: at first the tracker's
   * two issues and the pull request that the fixture begins with. All issues
   * share one. */
  const decided = { issue: 2, pull: 1, hidden: 0 };
  /** The state after each write, and the writes that had begun. */
  const states: State[] = [];
  let begun = 0;

  async function write(
    item: Pick<Item, "workId" | "kind" | "number" | "visible">,
    change: Partial<Pick<Item, "open" | "priority" | "title">>,
  ) {
    scratch.advance(1);
    const prior = state.get(item.workId);
    const partition =
      item.kind === "issue" ? "issue" : item.visible ? "pull" : "hidden";
    const next = {
      open: true,
      priority: null,
      title: `Work ${item.number}`,
      ...prior,
      ...item,
      ...change,
      updatedAtMs: scratch.clock.now(),
    };
    const { title, open, updatedAtMs, number } = next;
    begun += 1;
    if (item.kind === "issue")
      await keepIssue(hub, item.workId, updatedAtMs, {
        title,
        state: open ? "open" : "closed",
        ...(open ? {} : { closedAtMs: updatedAtMs }),
        ...(next.priority === null ? {} : { priority: next.priority }),
      });
    else
      await keepPull(hub, updatedAtMs, undefined, {
        repository: item.visible ? WIDGETS : SECRETS,
        facts: { prNumber: number, title, state: open ? "open" : "closed" },
      });
    // Not counted exactly: a Hub that has run half a minute settles what the
    // writes left behind, and those are decisions of the same partition. Every
    // write is still a later one than the partition's last.
    const stored = hub.hub.workItem(item.workId, [
      WIDGETS.repositoryId,
      SECRETS.repositoryId,
    ]);
    assert(stored);
    const revision = stored.item.evidenceRevision;
    assert(revision > decided[partition]);
    decided[partition] = revision;
    state.set(item.workId, { ...next, revision });
    states.push(new Map(state));
  }

  // One in ten stands in the repository that the viewer may not see.
  const items = Array.from({ length: 500 }, (_, index) => {
    const visible = index % 10 !== 0;
    const { repositoryId } = visible ? WIDGETS : SECRETS;
    const kind = index % 5 < 3 ? ("issue" as const) : ("pull" as const);
    const number = 1_000 + index;
    return {
      workId: `${kind}:${FORGE}:${repositoryId}:${number}`,
      kind,
      number,
      visible,
    };
  });
  for (const item of items)
    await write(
      item,
      item.kind === "issue" ? { priority: item.number % 5 } : {},
    );
  // The fixture's own three items leave, so that the model knows every one.
  for (const [workId, kind, number] of [
    [ISSUE, "issue", 12],
    [HIDDEN, "issue", 3],
    [PULL, "pull", 7],
  ] as const)
    await write(
      { workId, kind, number, visible: workId !== HIDDEN },
      { open: false },
    );
  states.splice(0, states.length - 1);
  begun = 0;

  /** Every kind of change the profile names, spread over all the items. */
  async function change(turn: number) {
    const item = items[(turn * 137) % items.length];
    assert(item);
    const { open = true, priority = null } = state.get(item.workId) ?? {};
    if (turn % 4 === 0) await write(item, { open: !open });
    else if (turn % 4 === 1 && item.kind === "issue")
      await write(item, { priority: ((priority ?? 0) + 2) % 5 });
    else await write(item, { title: `Renamed ${turn}` });
  }

  let writing = true;
  const writer = (async () => {
    const from = performance.now();
    for (let turn = 0; turn < CHANGES; turn++) {
      const due = from + (turn * 1_000) / CHANGES_PER_SECOND;
      await Bun.sleep(Math.max(0, due - performance.now()));
      await change(turn);
    }
    return (CHANGES * 1_000) / (performance.now() - from);
  })().finally(() => {
    writing = false;
  });

  /** Read one page, and which states held while the Hub answered. Which of
   * them it shows is looked up once the writes have ended: a reader that
   * waited for each write here would take turns with a slow disk, and no
   * write would then fall inside a page. */
  async function read(sort: Sort, cursor?: string) {
    const earliest = states.length - 1;
    const answer = await ask(
      hub,
      "feed",
      "/feed/work/list",
      asAlice,
      frame("work.list", {
        sort,
        limit: LIMIT,
        ...(cursor ? { pageCursor: cursor } : {}),
      }),
    );
    // A write that has begun may be decided before its promise says so. One
    // that begins later can't be in this answer.
    const latest = begun;
    expect(answer.status).toBe(200);
    const page = answer.payload as unknown as Page;
    const got = {
      items: page.items.map(
        ({ workId, title, evidenceRevision, updatedAtMs }) => ({
          workId,
          title,
          evidenceRevision,
          updatedAtMs,
        }),
      ),
      hasMore: page.page.hasMore,
      totalEstimate: page.page.totalEstimate,
    };
    return { page: page.page, got, earliest, latest };
  }
  type Read = Awaited<ReturnType<typeof read>>;

  /** Each page is the one after the last item of the page before, in one of
   * the states that held while it was answered. */
  function shownStates(sort: Sort, pages: readonly Read[]) {
    let last: Item | undefined;
    for (const { got, earliest, latest } of pages) {
      const held = states.slice(earliest, latest + 1);
      const match = held.find((one) =>
        Bun.deepEquals(pageOf(one, sort, last), got),
      );
      if (!match) expect(got).toEqual(pageOf(held[0] ?? state, sort, last));
      assert(match);
      last = match.get(got.items.at(-1)?.workId ?? "");
    }
  }

  const walks: { sort: Sort; start: number; end: number; pages: Read[] }[] = [];
  let changesDuringPages = 0;
  let rate = 0;
  try {
    while (writing) {
      const sort = SORTS[walks.length % SORTS.length] ?? [];
      const start = states.length - 1;
      const pages: Read[] = [];
      const watermarks = new Set<number>();
      let cursor: string | undefined;
      do {
        const from = begun;
        const one = await read(sort, cursor);
        changesDuringPages += one.latest - from;
        pages.push(one);
        watermarks.add(one.page.watermarkRevision);
        cursor = one.page.nextCursor ?? undefined;
      } while (cursor);
      expect(watermarks.size).toBe(1);
      walks.push({ sort, start, end: begun, pages });
    }
  } finally {
    writing = false;
    rate = await writer;
    console.log(
      `${rate.toFixed(1)} changes a second, ${walks.length} walks, ${changesDuringPages} changes during a page`,
    );
  }
  for (const { sort, start, end, pages } of walks) {
    shownStates(sort, pages);
    // What nobody wrote during the walk came exactly once.
    const seen = pages.flatMap(({ got }) => got.items.map((one) => one.workId));
    const [first, after] = [states[start], states[end]];
    assert(first && after);
    for (const item of first.values()) {
      const count = seen.filter((id) => id === item.workId).length;
      if (after.get(item.workId) === item)
        expect([item.workId, count]).toEqual([
          item.workId,
          item.open && item.visible ? 1 : 0,
        ]);
      if (!item.visible) expect(count).toBe(0);
    }
  }
  expect(walks.length).toBeGreaterThanOrEqual(SORTS.length);
  expect(changesDuringPages).toBeGreaterThanOrEqual(LEAST_CHANGES_DURING_PAGES);
}, 120_000);
