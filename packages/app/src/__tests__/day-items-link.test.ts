// Scope: the link from a part of a machine's bar in Last 24 hours to its items
// in Work: shown only where the hub lists them, reached by keyboard and left by
// Escape or by focus moving on.
import { expect, test } from "bun:test";
import type { HostCapacityEntry } from "@jig/protocol/contract";
import { Activity } from "../activity.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { useDocument } from "./dom.ts";
import { hello, NOW, snapshot } from "./fixtures.ts";
import { minute, shared } from "./health-case.ts";

useDocument();

const hosts: HostCapacityEntry[] = [
  {
    ...shared,
    hostId: "c".repeat(32),
    displayName: "Cedar",
    metrics24h: {
      completedAttempts: 6,
      failedAttempts: 3,
      abortedAttempts: 1,
      medianAttemptDurationMs: 26 * minute,
      slotUtilizationPct: 75.6,
    },
  },
];

function open(workFilters?: readonly string[]) {
  const state = {
    phase: "live",
    now: NOW,
    scopeEpoch: 1,
    authority: {
      ...hello,
      fleetScope: "all",
      ...(workFilters ? { workFilters } : {}),
    },
    view: {
      rows: new Map(),
      inbox: new Map(),
      health: { ...snapshot.health, hosts },
    },
  } as unknown as LiveState;
  const viewer = {
    state,
    list: async () => ({ items: [], page: { nextCursor: null } }),
  } as unknown as LiveViewer;
  return { view: new Activity(viewer, { on: true }) };
}

const figures = (view: Activity) => [
  ...view.root.querySelectorAll<HTMLElement>(".act-chart [data-tip]"),
];
const popover = (view: Activity) =>
  view.root.querySelector<HTMLElement>(".act-pop");

const link = (view: Activity) =>
  view.root.querySelector<HTMLAnchorElement>(".act-pop-link");
const parts = (view: Activity) => [
  ...view.root.querySelectorAll<HTMLElement>(".act-chart .act-seg[data-tip]"),
];

test("a part of the bar links to its items only where the hub can list them", () => {
  const older = open();
  document.body.append(older.view.root);
  try {
    parts(older.view)[1]?.focus();
    expect(popover(older.view)?.hidden).toBe(false);
    expect(link(older.view)?.hidden).toBe(true);
  } finally {
    older.view.dispose();
    older.view.root.remove();
  }
  const { view } = open(["endedOn"]);
  document.body.append(view.root);
  try {
    // Only the parts of the bar link, each to its own outcome and machine.
    expect(figures(view).flatMap(({ dataset }) => dataset.items ?? [])).toEqual(
      [
        `#work?ended=${"c".repeat(32)}.completed`,
        `#work?ended=${"c".repeat(32)}.failed`,
        `#work?ended=${"c".repeat(32)}.aborted`,
      ],
    );
    const failed = parts(view)[1];
    failed?.focus();
    expect(link(view)?.hidden).toBe(false);
    expect(link(view)?.textContent).toBe("Show these items");
    expect(link(view)?.getAttribute("href")).toBe(failed?.dataset.items ?? "");
    // The link follows the chart, so Tab from the figure reaches it.
    expect(view.root.querySelector(".act-chart")?.nextElementSibling).toBe(
      popover(view),
    );
    link(view)?.focus();
    expect(popover(view)?.hidden).toBe(false);
    // Escape closes it and gives the figure its focus back, without opening it.
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(popover(view)?.hidden).toBe(true);
    expect(document.activeElement).toBe(failed ?? null);
    // A part with no attempts has no link, and other figures none either.
    parts(view)[0]?.click();
    expect(link(view)?.hidden).toBe(false);
    figures(view)[4]?.click();
    expect(link(view)?.hidden).toBe(true);
    // Leaving the link for the rest of the page closes the popover.
    parts(view)[2]?.focus();
    link(view)?.focus();
    const away = document.createElement("button");
    document.body.append(away);
    away.focus();
    expect(popover(view)?.hidden).toBe(true);
    away.remove();
  } finally {
    view.dispose();
    view.root.remove();
  }
});
