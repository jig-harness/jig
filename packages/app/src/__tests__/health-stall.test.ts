import { expect, test } from "bun:test";
import { until, useDocument } from "./dom.ts";
import { scope } from "./fixtures.ts";
import { setup } from "./health-case.ts";

useDocument();

test("Health shows the worst pause to an operator and clears it when their grant narrows", async () => {
  using page = setup({
    fleetScope: "all",
    capabilities: ["work.read", "health.read", "work.operate"],
    healthStall: async () => ({
      ...scope,
      worst: { name: "round-offers", milliseconds: 712, rows: 87, bytes: 42 },
    }),
  });
  await until(() => page.text().includes("round-offers"));
  const card = page.fleet.root.querySelector<HTMLElement>(".health-stall");
  expect(card?.textContent).toContain("last hour");
  expect(card?.textContent).toContain("712 ms");
  expect(card?.textContent).toContain("87 rows");
  expect(card?.textContent).toContain("42 bytes");
  const { authority, scopeEpoch } = page.state();
  if (!authority) throw new Error("Missing test authority");
  page.change({
    authority: { ...authority, capabilities: ["work.read", "health.read"] },
    scopeEpoch: scopeEpoch + 1,
  });
  expect(card?.hidden).toBe(true);
  expect(card?.textContent).not.toContain("round-offers");
});

test("Health omits hub pauses for an older hub or a non-operator", async () => {
  using older = setup({
    fleetScope: "all",
    capabilities: ["work.read", "fleet.read", "fleet.admin"],
  });
  let requested = false;
  using reader = setup({
    fleetScope: "all",
    capabilities: ["work.read", "fleet.read"],
    healthStall: async () => {
      requested = true;
      return { ...scope, worst: null };
    },
  });
  await Promise.resolve();
  expect(older.text()).not.toContain("last hour");
  expect(reader.text()).not.toContain("last hour");
  expect(requested).toBe(false);
});
