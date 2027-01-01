// Scope: how many pull requests wait for the person, for every kind of them:
// one number in All, Merges, Work, the menu and the title, whichever lists the
// page has read, and none that is too small while the live list still comes.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { theirItems } from "../inbox-pulls.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerRefusal } from "../protocol.ts";
import { mountRelay } from "../relay.ts";
import { inboxHref, relayHref } from "../routes.ts";
import { unaskedWork } from "../unasked-work.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready, scope, snapshot } from "./fixtures.ts";
import { withStorage } from "./storage.ts";

useDocument();

const flags = [false, true];
const table = (["name", "team", "none"] as const).flatMap((review) =>
  flags.flatMap((conflict) =>
    flags.flatMap((draft) =>
      flags.flatMap((byJig) =>
        flags.flatMap((answered) =>
          flags.map((automatic) => ({
            review,
            conflict,
            draft,
            byJig,
            answered,
            automatic,
          })),
        ),
      ),
    ),
  ),
);
type Kind = (typeof table)[number];

const { mergeTarget } = ready;
if (!mergeTarget) throw new Error("The fixture has no merge target");

/** The forge takes an answered review back, and then only a conflict or a
 * draft keeps the pull request from being ready. */
function pull(prNumber: number, kind: Kind): ViewerRowUpdate {
  const { review, conflict, draft, byJig, answered, automatic } = kind;
  const asked = { name: ["octo"], team: ["example/people"], none: [] };
  const isReady = answered && !conflict && !draft;
  const blockers = [
    ...(conflict ? ["conflict" as const] : []),
    ...(answered ? [] : ["review-needed" as const]),
  ];
  return {
    ...ready,
    workId: `pull:github.com:1001:${prNumber}`,
    prNumber,
    title: `Change ${prNumber}`,
    isDraft: draft,
    ...(byJig ? {} : { openedOutside: true as const }),
    requestedReviewers: answered ? [] : asked[review],
    mergeTarget: { ...mergeTarget, prNumber } as NonNullable<
      ViewerRowUpdate["mergeTarget"]
    >,
    ...(isReady
      ? {}
      : {
          state: "blocked",
          mergeReadiness: "blocked",
          ...(blockers.length ? { blockerKinds: blockers } : {}),
        }),
    ...(automatic ? { autoMergeUntilMs: NOW + 60_000 } : {}),
  };
}

const waits = ({ review, conflict, draft, answered, automatic }: Kind) =>
  !draft && (answered ? !conflict && !automatic : review === "name");
const kinds = table.map((kind, i) => ({ kind, row: pull(100 + i, kind) }));
const rows = kinds.map(({ row }) => row);
const titles = kinds
  .filter(({ kind }) => waits(kind))
  .map(({ row }) => row.title ?? "");

const stateOf = (
  feed: readonly ViewerRowUpdate[],
  over: Partial<LiveState> = {},
) =>
  ({
    authority: {
      ...hello,
      capabilities: ["work.read", "work.merge"],
      workIdentities: [{ source: "github.com", id: "octo" }],
      repositories: [ready.repoId],
    },
    view: {
      cursor: snapshot.cursor,
      streamSeq: snapshot.streamSeq,
      health: snapshot.health,
      rows: new Map(feed.map((row) => [row.workId, row])),
      inbox: new Map(),
      readPosition: { serial: 1, atMs: NOW },
    },
    phase: "live",
    confirmedAtMs: NOW,
    current: true,
    dataVersion: 1,
    scopeEpoch: 1,
    now: NOW,
    ...over,
  }) as unknown as LiveState;

const NONE = { waiting: [], settled: [], waitingInAll: 0 };

/** The dashboard over this live feed. The list of Merges has pages of its own.
 * `tasks` is the Hub's answer to each read of the person's tasks. */
function open(
  feed: readonly ViewerRowUpdate[],
  {
    listed = feed,
    limit = 50,
    over = {} as Partial<LiveState>,
    tasks = async () => NONE,
  } = {},
) {
  let state = stateOf(feed, over);
  const listeners = new Set<(next: LiveState) => void>();
  let reads = 0;
  const viewer = {
    get state() {
      return state;
    },
    capacityFrom: 0,
    subscribe(listener: (next: LiveState) => void) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    setActive: () => undefined,
    dispose: () => listeners.clear(),
    forgetDevice: async () => undefined,
    openWork: { confirmed: () => false, set: () => undefined },
    status: async () => ({ serverTimeMs: NOW, messages: [], more: 0 }),
    list: async ({ pageCursor }: { pageCursor?: string }) => {
      const from = Number(pageCursor ?? 0);
      const hasMore = from + limit < listed.length;
      reads += 1;
      return {
        ...scope,
        items: listed.slice(from, from + limit),
        page: {
          ...snapshot.page,
          limit,
          hasMore,
          nextCursor: hasMore ? String(from + limit) : null,
          totalEstimate: listed.length,
        },
      };
    },
    show: async (workId: string) => ({
      row: listed.find((row) => row.workId === workId),
    }),
    merge: async () => ({ ...scope, items: [] }),
    change: async (kind: string) => {
      if (kind === "decision.list") return NONE;
      if (kind === "task.list") return tasks();
      return { repositories: null, revision: 1 };
    },
  } as unknown as LiveViewer;
  const root = document.createElement("div");
  document.body.append(root);
  location.hash = inboxHref();
  const unmount = mountRelay(root, viewer);
  const text = (selector: string) => {
    const node = root.querySelector<HTMLElement>(selector);
    return !node || node.closest("[hidden]")
      ? ""
      : (node.firstChild?.textContent ?? "");
  };
  const numbers = () => ({
    menu: text(".relay-nav .count.inbox"),
    all: text(".inbox-tabs a:nth-child(1) .count"),
    merges: text(".inbox-tabs a:nth-child(4) .count"),
    title: text(".heading-count"),
  });
  return {
    root,
    numbers,
    titles: () =>
      [...root.querySelectorAll(".inbox-merges .record-title")].map(
        (node) => node.textContent ?? "",
      ),
    set(next: LiveState) {
      state = next;
      for (const listener of listeners) listener(state);
    },
    async go(hash: string) {
      const before = reads;
      location.hash = hash;
      if (hash === inboxHref("merges")) await until(() => reads > before);
      await Bun.sleep(5);
      return numbers();
    },
    async next() {
      const before = reads;
      const button = [
        ...root.querySelectorAll<HTMLButtonElement>(".inbox-merges button"),
      ].find(({ textContent }) => textContent === "Next");
      if (!button || button.disabled) throw new Error("There is no next page");
      button.click();
      await until(() => reads > before);
      await Bun.sleep(5);
      return numbers();
    },
    [Symbol.dispose]() {
      unmount();
      root.remove();
      location.hash = "";
    },
  };
}
const everywhere = (number: string) => ({
  menu: number,
  all: number,
  merges: number,
  title: number,
});
const inWork = (number: string) => ({
  menu: number,
  all: "",
  merges: "",
  title: "",
});

test.each(kinds)("counts once, or not at all: $kind", ({ kind, row }) => {
  expect(theirItems(stateOf([row]))).toHaveLength(Number(waits(kind)));
});

test("All, Merges, Work, the menu and the title give one number over several pages of merges", () =>
  withStorage(async () => {
    const number = String(titles.length);
    expect(titles).toHaveLength(14);
    using page = open(rows, { limit: 20 });
    // Merges was never opened.
    await until(() => page.numbers().menu !== "");
    expect(page.numbers()).toEqual(everywhere(number));
    expect(await page.go(relayHref("work"))).toEqual(inWork(number));
    expect(await page.go(inboxHref())).toEqual(everywhere(number));
    // It is open, on each of its pages.
    expect(await page.go(inboxHref("merges"))).toEqual(everywhere(number));
    await until(() => page.titles().length > 0);
    expect(page.titles().toSorted()).toEqual(titles.toSorted());
    for (let i = 1; i < Math.ceil(rows.length / 20); i += 1)
      expect(await page.next()).toEqual(everywhere(number));
    // It was left again.
    expect(await page.go(inboxHref())).toEqual(everywhere(number));
    expect(await page.go(relayHref("work"))).toEqual(inWork(number));
  }));

test("a page of merges that knows more than the live feed changes no number", () =>
  withStorage(async () => {
    const [first, second] = kinds.filter(({ kind }) => waits(kind));
    if (!first || !second) throw new Error("The table has no two that wait");
    using page = open([first.row], { listed: [first.row, second.row] });
    expect(await page.go(inboxHref("merges"))).toEqual(everywhere("1"));
    expect(await page.go(relayHref("work"))).toEqual(inWork("1"));
    expect(await page.go(inboxHref("merges"))).toEqual(everywhere("1"));
    page.set(stateOf([first.row, second.row], { dataVersion: 2 }));
    await until(() => page.titles().length === 2);
    expect(page.numbers()).toEqual(everywhere("2"));
    expect(await page.go(relayHref("work"))).toEqual(inWork("2"));
  }));

test("while the first live list still comes, each number says that there may be more", () =>
  withStorage(async () => {
    const waiting = kinds.filter(({ kind }) => waits(kind));
    const [first] = waiting;
    if (!first) throw new Error("The table has none that waits");
    const loading: Partial<LiveState> = {
      phase: "catching-up",
      current: false,
      confirmedAtMs: undefined,
      parallelWork: true,
      progress: { received: 1, total: rows.length },
    };
    using page = open([first.row], { listed: rows, limit: 96, over: loading });
    const title = document.title;
    expect(page.numbers()).toEqual(everywhere("1+"));
    expect(await page.go(relayHref("work"))).toEqual(inWork("1+"));
    expect(await page.go(inboxHref("merges"))).toEqual(everywhere("1+"));
    // The list shows what its own page has read.
    await until(() => page.titles().length > 1);
    expect(page.titles().toSorted()).toEqual(titles.toSorted());
    // The window and the app's icon keep the number they had.
    expect(document.title).toBe(title);
    // Nothing has come yet that waits: that is no zero.
    page.set(stateOf([], { ...loading, dataVersion: 2 }));
    expect(page.numbers()).toMatchObject({ menu: "?", title: "?" });
    page.set(stateOf(rows, { dataVersion: 3 }));
    await until(() => page.numbers().menu === "14");
    expect(page.numbers()).toEqual(everywhere("14"));
    expect(document.title).not.toBe(title);
    // A newer list is read behind one that is whole.
    page.set(
      stateOf(rows, {
        ...loading,
        confirmedAtMs: NOW,
        dataVersion: 4,
      }),
    );
    expect(page.numbers()).toEqual(everywhere("14"));
  }));

/** Waits at each hour: a review that is asked by name. */
const one = pull(99, {
  review: "name",
  conflict: false,
  draft: false,
  byJig: false,
  answered: false,
  automatic: false,
});

test("a Hub from before tasks leaves each number as it is, at each read", () =>
  withStorage(async () => {
    let asked = 0;
    using page = open([one], {
      tasks: async () => {
        asked += 1;
        throw new ViewerRefusal("not-found");
      },
    });
    for (const [read, now] of [NOW, NOW + 3_600_000].entries()) {
      page.set(stateOf([one], { now, dataVersion: 2 + read }));
      await until(() => asked === read + 1);
      await Bun.sleep(5);
      expect(page.numbers()).toEqual(everywhere("1"));
      expect(await page.go(relayHref("work"))).toEqual(inWork("1"));
      expect(await page.go(inboxHref())).toEqual(everywhere("1"));
    }
  }));

test("after a failed read of the tasks each number that counts them says so, until the next one", () =>
  withStorage(async () => {
    let isBusy = true;
    using page = open([one], {
      tasks: async () => {
        if (isBusy) throw new ViewerRefusal("hub-busy");
        return NONE;
      },
    });
    await until(() => page.numbers().menu === "1+");
    // Merges counts no task.
    expect(page.numbers()).toEqual({ ...everywhere("1+"), merges: "1" });
    isBusy = false;
    page.set(stateOf([one], { now: NOW + 60_000, dataVersion: 2 }));
    await until(() => page.numbers().menu === "1");
    expect(page.numbers()).toEqual(everywhere("1"));
  }));

test("a review asked by name with a conflict is no second line about a decision", () => {
  const [asked] = kinds.filter(
    ({ kind }) => waits(kind) && kind.conflict && !kind.byJig,
  );
  if (!asked) throw new Error("The table has no review in a conflict");
  const row: ViewerRowUpdate = {
    ...asked.row,
    blockerKinds: ["conflict", "human-decision"],
  };
  const { authority, view } = stateOf([row]);
  expect(unaskedWork(view, authority).decisions).toEqual([]);
  const other = { ...row, requestedReviewers: [] };
  expect(
    unaskedWork(stateOf([other]).view, authority).decisions.map(
      ({ workId }) => workId,
    ),
  ).toEqual([row.workId]);
});

const FORGE = "github.com";
const asked = (
  prNumber: number,
  repoId: string,
  name: string,
  forge = FORGE,
): ViewerRowUpdate => ({
  ...pull(prNumber, {
    review: "name",
    conflict: false,
    draft: false,
    byJig: false,
    answered: false,
    automatic: false,
  }),
  workId: `pull:${forge}:${repoId.length}:${prNumber}`,
  repoId,
  requestedReviewers: [name],
});
/** Two owners at one forge and a second forge, each asked for both logins, for
 * a stranger and for a team that is named like a login. */
const ofOwners = [
  asked(1, "acme/app", "OCTO"),
  asked(2, "acme/app", "octo-labs"),
  asked(3, "acme/app", "stranger"),
  asked(4, "acme/app", "acme/octo"),
  asked(11, "labs/site", "octo"),
  asked(12, "labs/site", "Octo-Labs"),
  asked(13, "labs/site", "stranger"),
  asked(21, "acme/mirror", "octo", "forge.example"),
  asked(22, "acme/mirror", "octo-labs", "forge.example"),
];
type Logins = NonNullable<NonNullable<LiveState["authority"]>["reviewLogins"]>;
const login = (id: string, owners: string[], source = FORGE) => ({
  source,
  id,
  owners,
});
const owners: readonly (readonly [
  string,
  Logins | undefined,
  readonly number[],
  boolean,
])[] = [
  [
    "one login at both owners",
    [login("octo", ["acme", "labs"])],
    [1, 11],
    true,
  ],
  [
    "a login at each owner",
    [login("octo", ["acme"]), login("octo-labs", ["labs"])],
    [1, 12],
    true,
  ],
  [
    "the logins the other way round",
    [login("octo-labs", ["acme"]), login("octo", ["labs"])],
    [2, 11],
    true,
  ],
  ["no login at the second owner", [login("octo", ["acme"])], [1], true],
  [
    "a login at the other forge only",
    [login("octo", ["acme"], "forge.example")],
    [21],
    true,
  ],
  [
    "a login everywhere",
    [
      login("octo", ["acme", "labs"]),
      login("octo-labs", ["acme"], "forge.example"),
    ],
    [1, 11, 22],
    false,
  ],
  ["no login at all", [], [], true],
  ["the greeting gives no logins by owner", undefined, [], true],
];
const personWith = (
  reviewLogins?: Logins,
): { authority: NonNullable<LiveState["authority"]> } => ({
  authority: {
    ...hello,
    capabilities: ["work.read"],
    repositories: [...new Set(ofOwners.map(({ repoId }) => repoId))],
    // What a page from before `reviewLogins` goes by.
    workIdentities: [
      { source: FORGE, id: "octo" },
      { source: FORGE, id: "octo-labs" },
    ],
    ...(reviewLogins ? { reviewLogins } : {}),
  },
});
const CANNOT_TELL = "Jig cannot tell which login is yours";

test.each(owners)(
  "somebody with several owners has one number on every page: %s",
  (_, reviewLogins, mine, unknown) =>
    withStorage(async () => {
      const number = mine.length ? String(mine.length) : "";
      using page = open(ofOwners, { over: personWith(reviewLogins) });
      await until(() => page.numbers().menu === number);
      expect(page.numbers()).toEqual(everywhere(number));
      expect(await page.go(relayHref("work"))).toEqual(inWork(number));
      expect(await page.go(inboxHref("merges"))).toEqual(everywhere(number));
      await until(() => page.titles().length === mine.length);
      expect(page.titles().toSorted()).toEqual(
        mine.map((prNumber) => `Change ${prNumber}`).toSorted(),
      );
      const line = page.root.querySelector(".inbox-merges .merge-elsewhere");
      expect(line?.textContent?.includes(CANNOT_TELL)).toBe(unknown);
      if (unknown && !mine.length) {
        expect(
          page.root.querySelector(".inbox-merges .results-panel")?.textContent,
        ).toContain("No pull requests are listed here.");
      }
      expect(line?.querySelector("a")?.getAttribute("href")).toBe(
        "#work?work=pulls",
      );
      expect(await page.go(inboxHref())).toEqual(everywhere(number));
      expect(await page.go(relayHref("work"))).toEqual(inWork(number));
    }),
);

test("the unknown-login warning waits for a current feed after a failed reconnect", () =>
  withStorage(async () => {
    const live = stateOf(ofOwners, personWith());
    using page = open(ofOwners, { over: personWith() });
    await page.go(inboxHref("merges"));
    const panel = () =>
      page.root.querySelector(".inbox-merges .results-panel")?.textContent;
    await until(() => panel()?.includes(CANNOT_TELL) === true);
    const grid = page.root.querySelector(".view-grid");

    page.set({
      ...live,
      phase: "connecting",
      current: false,
      withheld: true,
      view: undefined,
    });
    expect(grid?.hasAttribute("data-covered")).toBe(true);

    page.set({ ...live, phase: "offline", current: false });
    expect(grid?.hasAttribute("data-covered")).toBe(false);
    expect(panel()).toContain("No pull requests are listed here.");
    expect(panel()).not.toContain(CANNOT_TELL);

    page.set({ ...live, phase: "catching-up", current: false });
    expect(panel()).not.toContain(CANNOT_TELL);
    page.set(live);
    await until(() => panel()?.includes(CANNOT_TELL) === true);
  }));

test("another login or another right changes the number and the list of an open page", () =>
  withStorage(async () => {
    const [both, each, , first] = owners.map(([, logins]) => logins);
    using page = open(ofOwners, { over: personWith(both) });
    await page.go(inboxHref("merges"));
    let version = 2;
    for (const [logins, feed, mine] of [
      [each, ofOwners, [1, 12]],
      [first, ofOwners, [1]],
      // The right to read the second owner's repositories is gone, and back.
      [first, ofOwners.slice(0, 4), [1]],
      [each, ofOwners.slice(4), [12]],
      [both, ofOwners, [1, 11]],
    ] as const) {
      page.set(
        stateOf(feed, {
          ...personWith(logins),
          dataVersion: version,
          scopeEpoch: version,
        }),
      );
      version += 1;
      await until(() => page.titles().length === mine.length);
      expect(page.titles().toSorted()).toEqual(
        mine.map((prNumber) => `Change ${prNumber}`).toSorted(),
      );
      expect(page.numbers()).toEqual(everywhere(String(mine.length)));
      expect(await page.go(inboxHref())).toEqual(
        everywhere(String(mine.length)),
      );
      await page.go(inboxHref("merges"));
    }
  }));

test("a greeting from an earlier Hub still identifies one login at one owner", () =>
  withStorage(async () => {
    const authority = {
      ...personWith().authority,
      repositories: ["acme/app"],
      workIdentities: [{ source: FORGE, id: "octo" }],
    };
    using page = open(ofOwners.slice(0, 4), { over: { authority } });
    expect(await page.go(inboxHref("merges"))).toEqual(everywhere("1"));
    expect(page.root.textContent).not.toContain(CANNOT_TELL);
  }));
