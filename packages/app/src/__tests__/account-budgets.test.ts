import { expect, test } from "bun:test";
import type { AccountBudget } from "@jig/protocol/contract";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { setup } from "./health-case.ts";

useDocument();

const gateway: AccountBudget = {
  name: "Gateway",
  provider: "openscale",
  shared: false,
  readAtMs: null,
  windows: [],
  limitUntilMs: NOW + 60_000,
};
const subscription: AccountBudget = {
  name: "Team Claude",
  provider: "anthropic",
  shared: true,
  readAtMs: NOW - 8 * 60_000,
  limitUntilMs: null,
  windows: [
    {
      name: "short",
      usedPercent: 88,
      reservePercent: 10,
      resetsAtMs: NOW + 3_600_000,
    },
  ],
};

test("Accounts put a reached limit first, mark old figures and disclose reserves on opening", async () => {
  const view = setup({
    fleetScope: "all",
    health: { accounts: [gateway, subscription] },
  });
  try {
    await view.settled();
    const rows = [
      ...view.fleet.root.querySelectorAll<HTMLElement>(
        ".account-budget summary",
      ),
    ];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Gateway");
    expect(rows[0]?.textContent).toContain("Limit reached");
    expect(rows[1]?.textContent).toContain("Team Claude");
    expect(rows[1]?.textContent).toContain("Was 12% left");
    expect(rows[1]?.textContent).toContain("8 min old");
    expect(rows[1]?.querySelector("meter")).toBeNull();
    const detail = rows[1]?.closest("details");
    if (!detail) throw new Error("account has no disclosure");
    detail.open = true;
    expect(detail.textContent).toContain("10% reserved");
    expect(detail.textContent).toContain("Shared account");
    rows[1]?.focus();
    view.change(
      {},
      {
        accounts: [
          gateway,
          {
            ...subscription,
            windows: [
              {
                name: "short",
                usedPercent: 0,
                reservePercent: 10,
                resetsAtMs: Number.MAX_SAFE_INTEGER,
              },
            ],
          },
          {
            ...gateway,
            name: "Other",
            windows: [
              {
                name: "short",
                usedPercent: 99,
                reservePercent: null,
                resetsAtMs: NOW + 1000,
              },
            ],
          },
        ],
      },
    );
    const retained =
      view.fleet.root.querySelector<HTMLDetailsElement>("details[open]");
    expect(retained?.textContent).toContain("Team Claude");
    expect(retained?.textContent).toContain("Reset unknown");
  } finally {
    view.fleet.dispose();
  }
});

test("an account at its limit never shows its other figures as free", async () => {
  const view = setup({
    fleetScope: "all",
    health: {
      accounts: [
        { ...subscription, readAtMs: NOW, limitUntilMs: NOW + 60_000 },
        {
          ...subscription,
          name: "Reserved",
          readAtMs: NOW,
          limitUntilMs: NOW + 60_000,
          windows: subscription.windows.map((window) => ({
            ...window,
            usedPercent: 92,
          })),
        },
        { ...gateway, name: "Unread", limitUntilMs: null },
      ],
    },
  });
  try {
    await view.settled();
    const rows = [
      ...view.fleet.root.querySelectorAll(".account-budget summary"),
    ].map((row) => row.textContent);
    expect(rows[0]).toContain("8% left");
    expect(rows[1]).toContain("Limit reached");
    expect(rows[1]).not.toContain("12% left");
    expect(rows[2]).toContain("Not reported");
  } finally {
    view.fleet.dispose();
  }
});

test("viewers without fleet scope see only when work waits for capacity", async () => {
  const view = setup({
    fleetScope: "none",
    health: {
      accounts: [gateway, subscription],
      capacityWaitUntilMs: NOW + 60_000,
    },
  });
  try {
    await view.settled();
    expect(view.text()).toContain("Work waits for capacity");
    expect(view.text()).not.toContain("Team Claude");
    expect(view.text()).not.toContain("Gateway");
    expect(view.text()).not.toContain("12% left");
  } finally {
    view.fleet.dispose();
  }
});
