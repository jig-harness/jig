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
  expect(next.repoIconsAt?.get("example/app")).toBe(NOW);
  expect(next.repoIconsAt?.get("example/tool")).toBe(NOW - 60_000);
});

test("an icon the Hub has not named for a day is dropped", () => {
  const old = view(
    { "example/app": APP, "example/tool": TOOL },
    { "example/app": NOW - ICON_KEEP_MS, "example/tool": NOW - 1 },
  );
  const next = withKnownIcons(view(), old, NOW);
  expect([...(next.repoIcons?.keys() ?? [])]).toEqual(["example/tool"]);
});

test("a batch without news keeps the icons' times, and a first answer dates its own", () => {
  const carried = shown.repoIcons ?? new Map<string, string>();
  const same = withKnownIcons(
    { ...view(), repoIcons: carried },
    shown,
    NOW + 5_000,
  );
  expect(same.repoIconsAt).toBe(shown.repoIconsAt);
  const first = withKnownIcons(view({ "example/app": APP }), undefined, NOW);
  expect(Object.fromEntries(first.repoIconsAt ?? [])).toEqual({
    "example/app": NOW,
  });
  const none = view();
  expect(withKnownIcons(none, undefined, NOW)).toBe(none);
});

test("an icon with no known time is not carried", () => {
  const undated = view({ "example/app": APP });
  expect(withKnownIcons(view({}), undated, NOW).repoIcons?.size).toBe(0);
});
