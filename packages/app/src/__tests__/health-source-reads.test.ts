import { expect, test } from "bun:test";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { minute, setup } from "./health-case.ts";

useDocument();

test("Health shows whether each source's reads work, how old they are and what deliveries took", async () => {
  const view = setup({
    health: {
      sourceReads: [
        {
          source: "linear",
          name: "example/app",
          state: "refused",
          readAtMs: NOW - 90 * minute,
          reason: "Linear refuses the key. Replace the Linear token file.",
        },
        {
          source: "github",
          name: "example/app",
          state: "ok",
          readAtMs: NOW - 2 * minute,
          reason: null,
          deliveries: { count: 12, averageMs: 8_000, slowestMs: 40_000 },
        },
        {
          source: "othertracker",
          name: "no-repository",
          state: "waiting",
          readAtMs: null,
          reason: null,
        },
        {
          source: "jira",
          name: "example/app",
          state: "ok",
          readAtMs: NOW - minute,
          reason: "3 issues could not be read. The Hub tries again by itself.",
        },
      ],
    },
  });
  try {
    await view.settled();
    const text = view.text();
    expect(text).toContain("Source reads");
    expect(text).toContain("Linear · example/app · Key refused");
    expect(text).toContain("Replace the Linear token file.");
    expect(text).toContain("GitHub · example/app · Reads work");
    expect(text).toContain("Last read whole 2m ago");
    expect(text).toContain(
      "12 deliveries in the last hour took effect after 8s on average, 40s at most.",
    );
    expect(text).toContain(
      "othertracker · issues of no repository · Not read yet",
    );
    expect(text).toContain("Never read whole");
    expect(text).toContain("Jira · example/app · Reads work");
    expect(text).toContain(
      "3 issues could not be read. The Hub tries again by itself.",
    );
    const alerts = () =>
      view.fleet.root.querySelector(".health-alerts")?.textContent ?? "";
    expect(alerts()).toContain("Linear refuses the key.");

    view.change({}, { sourceReads: [] });
    expect(view.text()).not.toContain("Source reads");
    expect(alerts()).not.toContain("Linear refuses");
  } finally {
    view.fleet.dispose();
  }
});
