import { expect, test } from "bun:test";
import { openDocument } from "../../../packages/app/src/__tests__/dom.ts";
import { Frame } from "../../../packages/app/src/frame.ts";
import { dashboardViews } from "./dashboard-views.ts";

test("the dashboard page names every main tab as the app does", async () => {
  const close = openDocument();
  try {
    const frame = new Frame(document.createElement("div"), "Ctrl K");
    const tabs = Array.from(
      frame.root.querySelectorAll(".relay-nav a"),
      (tab) => ({
        id: tab.getAttribute("href")?.slice(1),
        name: tab.querySelector(".tab-label")?.textContent,
      }),
    );
    expect(tabs).toEqual([...dashboardViews]);
  } finally {
    await close();
  }
});
