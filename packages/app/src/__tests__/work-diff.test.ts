import { expect, spyOn, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { until, useDocument } from "./dom.ts";
import { NOW, scope } from "./fixtures.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const pull: ViewerRowUpdate = {
  workId: "pull:github.com:123:7",
  repoId: "example/app",
  prNumber: 7,
  state: "waiting",
  hostId: null,
  evidenceRevision: 3,
  updatedAtMs: NOW,
  additions: 2,
  deletions: 1,
};

test("Work loads only the selected pull's changes on demand and displays names and hunks literally", async () => {
  const fixture = await writesFixture();
  fixture.rows(pull);
  const view = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  document.body.append(view.root);
  try {
    view.update(fixture.state, { section: "work", workId: pull.workId });
    const load = [...view.root.querySelectorAll("button")].find(
      (button) => button.textContent === "Show changes",
    );
    expect(load).toBeDefined();
    const read = spyOn(fixture.viewer, "workDiff").mockResolvedValue({
      ...scope,
      files: [
        {
          path: "<b>new</b>.ts",
          oldPath: "old.ts",
          binary: false,
          hunk: "@@ -1 +1 @@\n-previous\n+<img src=x>",
        },
        { path: "image.png", binary: true },
      ],
      truncated: true,
    });
    expect(read).not.toHaveBeenCalled();
    load?.click();
    await until(() => view.root.textContent?.includes("image.png") === true);
    expect(read).toHaveBeenCalledWith(pull.workId, expect.any(AbortSignal));
    expect(view.root.querySelector(".detail-lines")?.textContent).toBe(
      "Changed lines +2 −1",
    );
    expect(view.root.textContent).toContain("old.ts → <b>new</b>.ts");
    expect(view.root.textContent).toContain("Binary file");
    expect(view.root.textContent).toContain("Diff preview is truncated");
    expect(view.root.querySelector(".work-diff .good")?.textContent).toBe(
      "+<img src=x>",
    );
    expect(view.root.querySelector(".work-diff .bad")?.textContent).toBe(
      "-previous",
    );
    expect(view.root.querySelector(".work-diff img, .work-diff b")).toBeNull();

    const revised = { ...pull, evidenceRevision: pull.evidenceRevision + 1 };
    fixture.rows(revised);
    view.update(fixture.state, { section: "work", workId: pull.workId });
    expect(view.root.textContent).not.toContain("image.png");
    load?.click();
    await until(() => view.root.textContent?.includes("image.png") === true);

    view.update(
      { ...fixture.state, scopeEpoch: fixture.state.scopeEpoch + 1 },
      { section: "work", workId: pull.workId },
    );
    expect(view.root.textContent).not.toContain("image.png");
  } finally {
    view.dispose();
    view.root.remove();
  }
});
