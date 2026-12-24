import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type {
  HostCapacityEntry,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, snapshot } from "./fixtures.ts";
import { mine, shared } from "./health-case.ts";

useDocument();

const REPO = "sample/widgets";
const pubItem: ViewerInboxItem = {
  inboxId: "publication:0123456789abcdef01234567",
  workId: "issue:github.com:1001:22",
  repoId: REPO,
  category: "review-ready",
  summary: "Draft pull request waits for approval: #22 · Export report",
  createdAtMs: NOW - 60_000,
};
const exhaustedItem: ViewerInboxItem = {
  inboxId: "exhausted:issue:github.com:1001:23:1",
  workId: "issue:github.com:1001:23",
  repoId: REPO,
  category: "budget-exhausted",
  summary: "No attempts remain: #23 · Retry billing job",
  createdAtMs: NOW - 120_000,
};
const exhaustedRow: ViewerRowUpdate = {
  workId: exhaustedItem.workId,
  repoId: REPO,
  issueKey: "23",
  title: "Retry billing job",
  state: "waiting",
  evidenceRevision: 1,
  updatedAtMs: NOW - 120_000,
};

const followupItem: ViewerInboxItem = {
  ...exhaustedItem,
  inboxId: "followup:pull:github.com:1001:24:3",
  workId: "pull:github.com:1001:24",
  summary: "Follow-up needs a person: PR #24 · Check the rollout",
};

function mockViewer(initial: LiveState) {
  let current = initial;
  const listeners = new Set<(state: LiveState) => void>();
  const content = {
    commit: "a".repeat(40),
    title: "Export report",
    body: "Prepared draft",
    files: ["src/export.ts"],
    protectedFiles: [],
    diff: "+export",
  };
  const digest = `sha256:${createHash("sha256").update(publicationPreviewBytes(content)).digest("hex")}`;
  const sent: unknown[] = [];
  const viewer = {
    get state() {
      return current;
    },
    subscribe(listener: (state: LiveState) => void) {
      listeners.add(listener);
      listener(current);
      return () => listeners.delete(listener);
    },
    setActive() {
      return undefined;
    },
    dispose() {
      listeners.clear();
    },
    forgetDevice: async () => undefined,
    openWork: { confirmed: () => false, set: () => undefined },
    show: async () => ({
      row: {
        ...exhaustedRow,
        workId: followupItem.workId,
        state: "merged",
        evidenceRevision: 12,
      },
    }),
    publication: async () => ({
      preview: { ...content, digest },
      occurrenceId: pubItem.inboxId,
      attempt: 1,
      canApprove: true,
      canWithdraw: false,
    }),
    change: async (kind: string, intent: unknown) => {
      sent.push([kind, intent]);
      return { requestId: "req-1", state: "recorded" };
    },
  } as unknown as LiveViewer;
  const set = (patch: Partial<LiveState>) => {
    current = { ...current, ...patch };
    for (const listener of listeners) listener(current);
  };
  return { viewer, set, sent };
}

test("Relay hides Inbox tab count and card actions for kept unconfirmed items, then shows count and direct Publish once confirmed", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  location.hash = `#inbox/${encodeURIComponent(pubItem.inboxId)}`;

  const view = {
    cursor: snapshot.cursor,
    streamSeq: snapshot.streamSeq,
    health: snapshot.health,
    rows: new Map([[exhaustedRow.workId, exhaustedRow]]),
    inbox: new Map([
      [pubItem.inboxId, pubItem],
      [exhaustedItem.inboxId, exhaustedItem],
      [followupItem.inboxId, followupItem],
    ]),
  };
  const { viewer, set, sent } = mockViewer({
    authority: {
      ...hello,
      capabilities: ["work.read", "work.operate"],
    },
    view,
    kept: true,
    confirmedAtMs: NOW - 60_000,
    current: false,
    phase: "connecting",
    problem: undefined,
    diagnostic: undefined,
    now: NOW,
    scopeEpoch: 1,
    dataVersion: 1,
  });

  const { mountRelay } = await import("../relay.ts");
  const unmount = mountRelay(root, viewer);
  try {
    // Kept unconfirmed view: Inbox tab must NOT show a count, and card must offer no action.
    const inboxTab = () =>
      root.querySelector<HTMLAnchorElement>('nav a[href="#inbox"]');
    expect(inboxTab()?.textContent).toBe("Inbox");
    expect(root.querySelector(".work-detail .inbox-stage")?.textContent).toBe(
      "Unconfirmed",
    );
    expect(root.querySelector(".work-detail .open-work")).toBeNull();
    expect(root.querySelector(".work-detail .publication-result")).toBeNull();
    expect(root.querySelector(".work-detail button")).toBeNull();

    // Once the Hub confirms the view, tab shows 2 and direct Publish control mounts inside Inbox.
    set({ kept: false, current: true, phase: "live", dataVersion: 2 });
    expect(inboxTab()?.textContent).toContain("3");
    // What waits on a person stays counted while a later feed catches up.
    set({ phase: "catching-up", parallelWork: true, current: false });
    expect(inboxTab()?.textContent).toContain("3");
    set({ phase: "live", current: true });
    expect(root.querySelector(".work-detail .inbox-stage")?.textContent).toBe(
      "Waiting",
    );
    expect(root.querySelector(".work-detail .open-work")).not.toBeNull();
    await until(
      () =>
        root.querySelector(".work-detail .publication-result button") !== null,
    );
    const publishBtn = root.querySelector<HTMLButtonElement>(
      ".work-detail .publication-result button",
    );
    expect(publishBtn?.textContent).toBe("Publish");
    expect(root.querySelector(".inbox-publication-commit")?.textContent).toBe(
      "a".repeat(40),
    );
    publishBtn?.click();
    await until(() => sent.length > 0);
    expect(sent[0]).toEqual([
      "work.publication.decide",
      expect.objectContaining({
        workId: pubItem.workId,
        action: "approve",
      }),
    ]);

    // Switching to an exhausted item mounts HubActions directly inside the Inbox card.
    location.hash = `#inbox/${encodeURIComponent(exhaustedItem.inboxId)}`;
    window.dispatchEvent(new Event("hashchange"));
    expect(
      root.querySelector(".work-detail .hub-actions:not([hidden])"),
    ).not.toBeNull();
    const actions = root.querySelector(".work-detail .hub-actions");
    const buttonNamed = (name: string) =>
      [
        ...(actions?.querySelectorAll<HTMLButtonElement>(
          ".quick-actions button",
        ) ?? []),
      ].find((button) => button.textContent === name);
    expect(actions?.querySelector("details")?.hidden).toBe(true);
    expect(buttonNamed("Retry")).toBeDefined();
    buttonNamed("Retry")?.click();
    expect(sent).toHaveLength(1);
    buttonNamed("Retry it")?.click();
    await until(() => sent.length === 2);
    expect(sent[1]).toEqual([
      "work.retry",
      expect.objectContaining({ expectedInboxId: exhaustedItem.inboxId }),
    ]);

    location.hash = `#inbox/${encodeURIComponent(followupItem.inboxId)}`;
    window.dispatchEvent(new Event("hashchange"));
    const followupButton = (label: string) =>
      [
        ...root.querySelectorAll<HTMLButtonElement>(
          ".work-detail .quick-actions button",
        ),
      ].find(
        (button) => button.textContent === label && !button.closest("[hidden]"),
      );
    await until(() => followupButton("Retry follow-up") !== undefined);
    followupButton("Retry follow-up")?.click();
    followupButton("Retry it")?.click();
    await until(() => sent.length === 3);
    expect(sent[2]).toEqual([
      "work.retry",
      expect.objectContaining({
        workId: followupItem.workId,
        expectedEvidenceRevision: 12,
        expectedInboxId: followupItem.inboxId,
      }),
    ]);
    set({
      view: {
        ...view,
        health: { ...view.health, degradedSources: ["inbox:truncated"] },
      },
    });
    expect(inboxTab()?.textContent).toContain("3+");
  } finally {
    unmount();
    root.remove();
    location.hash = "";
  }
});

/** The page of a person who may see the fleet, in the middle of a load. */
async function openPage(view = pageView([shared], 1)) {
  const root = document.createElement("div");
  document.body.append(root);
  location.hash = "#work";
  const { viewer, set } = mockViewer({
    authority: { ...hello, fleetScope: "all" },
    view,
    progress: { received: 200, total: 900 },
    confirmedAtMs: undefined,
    current: false,
    phase: "catching-up",
    problem: undefined,
    diagnostic: undefined,
    now: NOW,
    scopeEpoch: 1,
    dataVersion: 1,
  });
  const { mountRelay } = await import("../relay.ts");
  const unmount = mountRelay(root, viewer);
  return {
    set,
    root,
    text: (selector: string) => root.querySelector(selector)?.textContent ?? "",
    [Symbol.dispose]() {
      unmount();
      root.remove();
      location.hash = "";
    },
  };
}

const pageView = (
  hosts: HostCapacityEntry[] | undefined,
  activeHosts: number,
) => ({
  cursor: snapshot.cursor,
  streamSeq: snapshot.streamSeq,
  health: { ...snapshot.health, activeHosts, ...(hosts ? { hosts } : {}) },
  rows: new Map([[exhaustedRow.workId, exhaustedRow]]),
  inbox: new Map(),
});

test("the page counts the hosts that are on", async () => {
  const off = { ...mine, status: "offline" as const };
  using page = await openPage(pageView([shared, off], 1));
  const { set, text } = page;
  expect(text(".view-hint")).toContain("1 of 2 machines online");
  set({ view: pageView([shared, mine], 2), dataVersion: 2 });
  expect(text(".view-hint")).toContain(" · 2 machines online");
  set({ view: pageView([off], 0), dataVersion: 3 });
  expect(text(".view-hint")).toContain("0 of 1 machine online");
  // A person who may not read Health is told of no host.
  set({ view: pageView(undefined, 0), dataVersion: 4 });
  expect(text(".view-hint")).not.toContain("online");
});

test("a page that went offline in the middle of a load reads no list", async () => {
  using page = await openPage();
  const { set, text } = page;
  expect(text(".connection-detail")).toContain("Reading the newest list");
  set({ phase: "offline", problem: "Hub connection interrupted." });
  expect(text(".connection-detail")).not.toContain("Reading");
});

test("the connection notice shows the retained failure detail to an operator", async () => {
  using page = await openPage();
  const { set, root, text } = page;
  set({
    phase: "offline",
    problem: "Can’t reach Jig. (invalid-reply)",
    diagnostic: "invalid-reply: viewer.hello: the message is not JSON",
  });
  await until(
    () =>
      text(".connection-detail").includes("Can’t reach Jig. (invalid-reply)"),
    3_000,
  );
  const detail = root.querySelector<HTMLElement>(".connection-diagnostic");
  expect(detail?.hidden).toBe(false);
  expect(detail?.textContent).toBe(
    "invalid-reply: viewer.hello: the message is not JSON",
  );
  set({
    phase: "connecting",
    problem: undefined,
    diagnostic: undefined,
    dataVersion: 2,
  });
  expect(detail?.hidden).toBe(true);
  expect(text(".connection-detail")).not.toContain("viewer.hello");
});

test("a page that reconnects covers its content and keeps what was typed", async () => {
  using page = await openPage();
  const { set, root } = page;
  const known = {
    view: pageView([shared], 1),
    withheld: false,
    phase: "catching-up",
  } as const;
  set(known);
  const grid = root.querySelector(".view-grid");
  const search = () =>
    root.querySelector<HTMLInputElement>(".view-grid .query-find input");
  const typed = search();
  if (!typed) throw new Error("Work has no search field");
  typed.value = "billing";
  typed.focus();
  expect(grid?.hasAttribute("data-covered")).toBe(false);

  set({ view: undefined, withheld: true, phase: "connecting" });
  expect(grid?.hasAttribute("data-covered")).toBe(true);
  // A browser takes the focus out of what it no longer shows.
  typed.blur();

  set(known);
  expect(grid?.hasAttribute("data-covered")).toBe(false);
  expect(search()).toBe(typed);
  expect(typed.value).toBe("billing");
  expect(document.activeElement).toBe(typed);
});
