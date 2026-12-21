import { expect, test } from "bun:test";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { minute, setup } from "./health-case.ts";

useDocument();

test("Health shows the GitHub request wait with its end and usage", async () => {
  const view = setup({
    health: {
      sourceBudgetWaits: [
        {
          ownerId: "7",
          repositoryId: "11",
          activity: "background",
          resource: "core",
          limit: 5000,
          used: 4000,
          retryAtMs: NOW + minute,
        },
      ],
    },
  });
  try {
    await view.settled();
    expect(view.text()).toContain("GitHub owner 7");
    expect(view.text()).toContain("Background reads");
    expect(view.text()).toContain("4000 of 5000");
    expect(view.text()).toContain(new Date(NOW + minute).toISOString());
    view.change({ now: NOW + minute });
    expect(view.text()).not.toContain("GitHub owner 7");
  } finally {
    view.fleet.dispose();
  }
});
