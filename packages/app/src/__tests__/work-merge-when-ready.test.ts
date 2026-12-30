// Scope: Work's details of an open pull request that is not ready: the Merge
// page's switch and reasons, a link in place of its button, and no read for
// anything else.
import { expect, test } from "bun:test";
import type { MergeControl, ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "../live-viewer.ts";
import { ViewerRefusal } from "../protocol.ts";
import { relayHref, type Section } from "../routes.ts";
import { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, ready } from "./fixtures.ts";
import { mergeable } from "./inbox-fixture.ts";
import { issue, writesFixture } from "./personal-fixtures.ts";
import { withStorage } from "./storage.ts";

useDocument();

const MERGES = ["work.read", "work.operate", "work.merge"];
const waiting: ViewerRowUpdate = {
  ...ready,
  state: "waiting",
  mergeReadiness: "blocked",
  url: "https://github.com/example/app/pull/7",
};
const offered: Partial<MergeControl> = {
  button: "none",
  whenReady: "off",
  waitsFor: ["checks"],
};
const wish = {
  requestId: "wish-1",
  mode: "when-ready",
  stage: "waiting",
  askedBy: "kit",
  askedAtMs: NOW,
  endsAtMs: NOW + 7 * 86_400_000,
  headSha: "a".repeat(40),
} as const;

/** The details over a Hub whose answers the test sets, in the document. */
async function open(
  row: ViewerRowUpdate,
  control: Partial<MergeControl> = offered,
  capabilities: readonly string[] = MERGES,
  section: Section = "work",
) {
  const fixture = await writesFixture();
  const answer = (over: Partial<MergeControl>) =>
    mergeable({ workId: row.workId, ...over });
  const hub = {
    control: answer(control),
    reads: 0,
    sent: [] as [string, Record<string, unknown>][],
    onRead: undefined as (() => Promise<void>) | undefined,
    onChange: async () => undefined as unknown,
  };
  fixture.hub.row = row;
  Object.defineProperties(fixture.viewer, {
    merge: {
      value: async () => {
        hub.reads += 1;
        if (hub.onRead) await hub.onRead();
        return { items: [hub.control], truncated: false };
      },
    },
    change: {
      value: async (kind: string, payload: Record<string, unknown>) => {
        hub.sent.push([kind, payload]);
        await hub.onChange();
        return { requestId: "wish-1", state: "recorded", recordedAtMs: NOW };
      },
    },
  });
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  document.body.append(view.root);
  const show = (
    over: Partial<LiveState> = {},
    workId: string | undefined = row.workId,
    at: Section = section,
  ) =>
    view.update(
      { ...fixture.state, ...over },
      { section: at, ...(workId ? { workId } : {}) },
    );
  fixture.rows(row);
  fixture.set({
    authority: { ...hello, capabilities: [...capabilities] } as never,
  });
  show();
  const standing = () =>
    view.root.querySelector<HTMLElement>(".merge-standing:not([hidden])");
  const toggle = () =>
    standing()?.querySelector<HTMLElement>('[role="switch"]') ?? undefined;
  return {
    ...{ view, fixture, hub, show, answer, standing, toggle },
    answered: () =>
      until(
        () => !!standing()?.querySelector('[data-merge-status="answered"]'),
      ),
    /** What the block says, without the commit that Merge shows above it. */
    said: () =>
      [...(standing()?.querySelectorAll(":scope > :not(.merge-id)") ?? [])].map(
        ({ textContent }) => textContent,
      ),
    [Symbol.dispose]() {
      view.dispose();
      view.root.remove();
    },
  };
}

const settle = () => Bun.sleep(5);

test("the switch is turned on and off in Work, and says who and until when", () =>
  withStorage(async () => {
    using page = await open(waiting);
    const { hub, answer, answered, toggle, said } = page;
    await answered();
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(said()).toContain("Waiting for checks to finish.");
    hub.onChange = async () => {
      hub.control = answer({ ...offered, whenReady: "unavailable", wish });
    };
    toggle()?.click();
    await until(() => toggle()?.getAttribute("aria-checked") === "true");
    await answered();
    expect(hub.sent).toMatchObject([
      [
        "merge.wish",
        {
          workId: waiting.workId,
          mode: "when-ready",
          expectedHeadSha: "a".repeat(40),
          expectedEvidenceRevision: 1,
        },
      ],
    ]);
    expect(said()[0]).toBe("Auto-merge on");
    expect(said()[1]).toStartWith("Switched on by kit until ");
    expect(said()[1]).toEndWith("Waiting for checks to finish.");
    hub.onChange = async () => {
      hub.control = answer({
        ...offered,
        wish: { ...wish, stage: "ended", endReason: "withdrawn" },
      });
    };
    toggle()?.click();
    await until(() => toggle()?.getAttribute("aria-checked") === "false");
    await answered();
    expect(hub.sent[1]).toMatchObject([
      "merge.withdraw",
      { workId: waiting.workId, requestId: "wish-1" },
    ]);
    expect(said().slice(0, 2)).toEqual([
      "Switch ended",
      "Nothing merged. You switched off this request.",
    ]);
  }));

const none = { button: "none", whenReady: "unavailable" } as const;
const WITHOUT: readonly [
  string,
  Partial<MergeControl>,
  readonly string[],
  string | undefined,
][] = [
  ["a person who only reads", none, ["work.read"], undefined],
  [
    "a person who may stop work but not merge",
    { ...none, unavailable: "not-permitted" },
    ["work.read", "work.operate"],
    "Merging needs permission. Ask the owner for access.",
  ],
  [
    "a hold",
    { ...none, unavailable: "held", waitsFor: ["hold"] },
    MERGES,
    "A person must lift the hold before this can merge.",
  ],
  [
    "protected files",
    {
      ...none,
      unavailable: "protected-paths",
      waitsFor: ["checks"],
      protectedPaths: { digest: "sha256:x", total: 1 },
    },
    MERGES,
    "Read the protected files before merging.",
  ],
  [
    "protected files on a phone",
    { ...none, unavailable: "needs-computer" },
    MERGES,
    "Use a computer to merge.",
  ],
  [
    "a failed check",
    { ...none, waitsFor: ["check-failed"], failedChecks: ["gates"] },
    MERGES,
    "Waiting for a failed check to be fixed. Failed checks: gates.",
  ],
  [
    "a merge check that found problems",
    { ...none, unavailable: "failed-check" },
    MERGES,
    "Fix these problems, then check the next commit.",
  ],
  [
    "merging through Jig turned off",
    { ...none, unavailable: "no-merge-identity" },
    MERGES,
    "Merging through Jig is off for this repository. Merge this pull request on GitHub.",
  ],
];

test.each(WITHOUT)(
  "Work gives the Merge page's reason for %s, and no switch",
  (_name, control, capabilities, reason) =>
    withStorage(async () => {
      const texts: string[][] = [];
      for (const section of ["merge", "work"] as const) {
        using page = await open(waiting, control, capabilities, section);
        if (reason === undefined) {
          await settle();
          expect(page.standing()).toBeNull();
          expect(page.hub.reads).toBe(0);
        } else {
          await page.answered();
          expect(page.said()).toContain(reason);
        }
        expect(page.toggle()).toBeUndefined();
        texts.push(page.said() as string[]);
      }
      expect(texts[1]).toEqual(texts[0] as string[]);
    }),
);

test("a request for an older commit is refused, and Work shows the new one", () =>
  withStorage(async () => {
    using page = await open(waiting);
    const { hub, answer, answered, toggle, standing } = page;
    await answered();
    expect(standing()?.querySelector(".merge-id")?.textContent).toBe(
      "aaaaaaa → main",
    );
    hub.onChange = async () => {
      hub.control = answer({
        ...offered,
        headSha: "d".repeat(40),
        evidenceRevision: 2,
      });
      throw new ViewerRefusal("stale-revision");
    };
    toggle()?.click();
    await until(() => !!standing()?.textContent?.includes("ddddddd"));
    await answered();
    expect(hub.sent).toHaveLength(1);
    expect(standing()?.textContent).toContain("This request changed.");
    expect(standing()?.textContent).not.toContain("aaaaaaa");
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    // The next press is for the commit that stands there now.
    hub.onChange = async () => undefined;
    toggle()?.click();
    await until(() => hub.sent.length === 2);
    expect(hub.sent[1]?.[1]).toMatchObject({
      expectedHeadSha: "d".repeat(40),
      expectedEvidenceRevision: 2,
    });
  }));

test("a ready pull request has the link to Merge and no Merge button", () =>
  withStorage(async () => {
    using page = await open(
      { ...ready, url: waiting.url as string },
      {},
      MERGES,
      "merge",
    );
    const labels = () =>
      [...page.view.root.querySelectorAll("button")].map(
        ({ textContent }) => textContent,
      );
    await page.answered();
    expect(labels()).toContain("Merge");
    // The same details, turned to Work without being opened again.
    page.show({}, ready.workId, "work");
    await until(() => !!page.standing()?.querySelector("a"));
    expect(labels()).not.toContain("Merge");
    expect(page.toggle()).toBeUndefined();
    expect(page.standing()?.previousElementSibling?.className).toBe(
      "work-actions",
    );
    const href = relayHref("merge", ready.workId);
    expect(page.standing()?.querySelector("a")?.getAttribute("href")).toBe(
      href,
    );
    expect(
      page.view.root.querySelector(".detail-links a")?.getAttribute("href"),
    ).toBe(href);
    // Back on Merge the button stands where it stood.
    page.show({}, ready.workId, "merge");
    await until(() => labels().includes("Merge"));
    expect(page.standing()?.parentElement?.className).toBe("detail-body");
  }));

test("Work reads for the open pull request alone, and as often as Merge", () =>
  withStorage(async () => {
    const reads = async (
      row: ViewerRowUpdate,
      section: Section = "work",
      over: Partial<LiveState> = {},
    ) => {
      using page = await open(row, offered, MERGES, section);
      page.show(over);
      await settle();
      // Three answers of the feed, and three paints that bring nothing new.
      for (let version = 10; version < 13; version += 1) {
        page.show({ ...over, dataVersion: version });
        await settle();
        page.show({ ...over, dataVersion: version, now: NOW + version });
        await settle();
      }
      return page.hub.reads;
    };
    const onMerge = await reads(waiting, "merge");
    expect(onMerge).toBe(4);
    expect(await reads(waiting)).toBe(onMerge);
    expect(await reads(issue)).toBe(0);
    expect(await reads({ ...waiting, state: "closed" })).toBe(0);
    expect(await reads({ ...waiting, state: "merged" })).toBe(0);
    for (const section of ["epic", "health"] as const)
      expect(await reads(waiting, section)).toBe(0);
  }));

test("Work shows merge status only on the pull request while its read is pending or fails", () =>
  withStorage(async () => {
    const pull = { ...waiting };
    delete pull.url;
    using page = await open(issue, offered, ["work.read", "work.merge"]);
    const { fixture, hub, show, standing } = page;
    fixture.rows(issue, pull);
    const read = Promise.withResolvers<void>();
    hub.onRead = () => read.promise;
    const status = () =>
      standing()?.querySelector<HTMLElement>("[data-merge-status]")?.dataset
        .mergeStatus ?? "hidden";

    const visit = (row: ViewerRowUpdate) => {
      fixture.hub.row = row;
      show({}, row.workId);
    };
    const seen = [status()];
    visit(pull);
    expect(hub.reads).toBe(1);
    seen.push(status());
    visit(issue);
    seen.push(status());

    visit(pull);
    expect(hub.reads).toBe(2);
    read.reject(new TypeError("connection lost"));
    // Let the rejection reach the pane before taking the next reading.
    await new Promise<void>((done) => setImmediate(done));
    seen.push(status());
    visit(issue);
    seen.push(status());

    expect(seen).toEqual([
      "hidden",
      "checking",
      "hidden",
      "checking",
      "hidden",
    ]);
    expect(hub.reads).toBe(2);
  }));

test("a list with nothing open causes no read, and closing one ends them", () =>
  withStorage(async () => {
    using page = await open(waiting);
    await page.answered();
    const { reads } = page.hub;
    const view = page.fixture.state.view as NonNullable<LiveState["view"]>;
    for (let version = 20; version < 23; version += 1) {
      page.view.update(
        { ...page.fixture.state, dataVersion: version },
        { section: "work" },
      );
      await settle();
    }
    expect(page.hub.reads).toBe(reads);
    expect(page.standing()).toBeNull();
    // A Hub without feeds has no Merge page either.
    page.show({ dataVersion: 30, view: { ...view, listed: 51 } });
    await settle();
    expect(page.hub.reads).toBe(reads);
  }));

test("a request without an answer holds the switch until it is checked", () =>
  withStorage(async () => {
    using page = await open(waiting);
    const { view, hub, answered, toggle } = page;
    await answered();
    hub.onChange = async () => {
      throw new TypeError("connection lost");
    };
    toggle()?.click();
    const check = () =>
      [...view.root.querySelectorAll("button")].find(
        ({ textContent }) => textContent === "Check request",
      );
    await until(() => check() !== undefined);
    const sent = hub.sent.length;
    const key = hub.sent[0]?.[1].idempotencyKey;
    expect(toggle()?.getAttribute("aria-disabled")).toBe("true");
    toggle()?.click();
    await settle();
    expect(hub.sent).toHaveLength(sent);
    expect(page.said()).toContain("Checking whether Jig got this.");
    hub.onChange = async () => undefined;
    check()?.click();
    await until(() => check() === undefined && hub.sent.length > sent);
    expect(new Set(hub.sent.map(([, wish]) => wish.idempotencyKey))).toEqual(
      new Set([key]),
    );
  }));

test("the switch comes below Work's own controls and keeps the focus", () =>
  withStorage(async () => {
    using page = await open(waiting);
    const { view, hub, answer, answered, toggle, standing } = page;
    const own = view.root.querySelector(".work-actions") as HTMLElement;
    const nodes = [...own.querySelectorAll("button, summary, select")];
    expect(nodes.length).toBeGreaterThan(0);
    await answered();
    expect(own.nextElementSibling).toBe(standing());
    expect([...own.querySelectorAll("button, summary, select")]).toEqual(nodes);
    const { promise, resolve } = Promise.withResolvers<void>();
    hub.onChange = async () => {
      await promise;
      hub.control = answer({ ...offered, whenReady: "unavailable", wish });
    };
    toggle()?.focus();
    toggle()?.click();
    await until(() => hub.sent.length === 1);
    // While Jig is asked it stays, says why it cannot be pressed, and a second
    // press sends nothing.
    expect(toggle()?.getAttribute("aria-disabled")).toBe("true");
    expect(standing()?.textContent).toContain("Checking whether Jig got this.");
    expect(document.activeElement).toBe(toggle() as HTMLElement);
    toggle()?.click();
    resolve();
    await until(() => toggle()?.getAttribute("aria-checked") === "true");
    await answered();
    expect(toggle()?.hasAttribute("aria-disabled")).toBe(false);
    expect(document.activeElement).toBe(toggle() as HTMLElement);
    expect(hub.sent).toHaveLength(1);
    // Where the switch goes, the focus stays with what says why.
    hub.control = answer({ ...none, unavailable: "held", waitsFor: ["hold"] });
    page.show({ dataVersion: 40 });
    await until(() => toggle() === undefined);
    expect(document.activeElement).toBe(standing());
  }));
