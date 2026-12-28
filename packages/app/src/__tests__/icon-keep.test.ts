import { expect, test } from "bun:test";
import { ICON_KEEP_MS, withKnownIcons } from "../icon-keep.ts";
import type { CommittedView } from "../viewer-state.ts";
import { NOW, snapshot } from "./fixtures.ts";

const icon = (text: string) =>
  `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><title>${text}</title></svg>`, "utf8").toString("base64")}`;
const APP = icon("app");
const TOOL = icon("tool");
const NEW_APP = icon("app, redrawn");

function view(
  icons?: Record<string, string>,
  at?: Record<string, number>,
): CommittedView {
  return {
    cursor: "feed",
    streamSeq: 1,
    rows: new Map(),
    inbox: new Map(),
    health: snapshot.health,
    ...(icons ? { repoIcons: new Map(Object.entries(icons)) } : {}),
    ...(at ? { repoIconsAt: new Map(Object.entries(at)) } : {}),
  };
}

const shown = view(
  { "example/app": APP, "example/tool": TOOL },
  { "example/app": NOW - 60_000, "example/tool": NOW - 60_000 },
);

test("an answer that names no icons leaves the known ones standing", () => {
  for (const answer of [view(), view({})]) {
    const next = withKnownIcons(answer, shown, NOW);
    expect(next.repoIcons).toBe(shown.repoIcons);
    expect(Object.fromEntries(next.repoIconsAt ?? [])).toEqual({
      "example/app": NOW - 60_000,
      "example/tool": NOW - 60_000,
    });
  }
});

test("an icon the Hub sends replaces the shown one at once and counts from now", () => {
  const next = withKnownIcons(view({ "example/app": NEW_APP }), shown, NOW);
  expect(Object.fromEntries(next.repoIcons ?? [])).toEqual({
    "example/app": NEW_APP,
    "example/tool": TOOL,
  });
  // The Hub's own icon has no time; the one it left out keeps its own.
  expect(Object.fromEntries(next.repoIconsAt ?? [])).toEqual({
    "example/tool": NOW - 60_000,
  });
});

test("an icon the Hub has not named for a day is dropped", () => {
  const old = view(
    { "example/app": APP, "example/tool": TOOL },
    { "example/app": NOW - ICON_KEEP_MS, "example/tool": NOW - 1 },
  );
  const next = withKnownIcons(view(), old, NOW);
  expect([...(next.repoIcons?.keys() ?? [])]).toEqual(["example/tool"]);
});

test("a batch without news keeps the icons' times, and a first answer's icons are the Hub's own", () => {
  const carried = shown.repoIcons ?? new Map<string, string>();
  const same = withKnownIcons(
    { ...view(), repoIcons: carried },
    shown,
    NOW + 5_000,
  );
  expect(same.repoIconsAt).toBe(shown.repoIconsAt);
  const first = withKnownIcons(view({ "example/app": APP }), undefined, NOW);
  expect(first.repoIcons?.get("example/app")).toBe(APP);
  expect(first.repoIconsAt).toBeUndefined();
  const none = view();
  expect(withKnownIcons(none, undefined, NOW)).toBe(none);
});

test("an icon of the Hub's own that an answer leaves out is carried from then", () => {
  const own = view({ "example/app": APP });
  const next = withKnownIcons(view({}), own, NOW);
  expect(next.repoIcons?.get("example/app")).toBe(APP);
  expect(next.repoIconsAt?.get("example/app")).toBe(NOW);
  expect(
    withKnownIcons(view({}), next, NOW + ICON_KEEP_MS).repoIcons?.size,
  ).toBe(0);
});

test("in a page left open, a carried icon goes within a day while the Hub's own stay", () => {
  // The Hub names the app's icon; the tool's it named last two hours ago.
  let shownNow = withKnownIcons(
    view({ "example/app": APP }),
    view(
      { "example/app": APP, "example/tool": TOOL },
      { "example/tool": NOW - 2 * 3_600_000 },
    ),
    NOW,
  );
  // Then only batches without news, for two days.
  for (let at = NOW; at <= NOW + 2 * ICON_KEEP_MS; at += 3_600_000) {
    const answer = shownNow.repoIcons ?? new Map<string, string>();
    shownNow = withKnownIcons({ ...view(), repoIcons: answer }, shownNow, at);
  }
  expect([...(shownNow.repoIcons?.keys() ?? [])]).toEqual(["example/app"]);
});
