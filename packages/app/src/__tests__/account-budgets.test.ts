import { expect, test } from "bun:test";
import type { AccountBudget } from "@jig/protocol/contract";
import {
  budgetLegend,
  budgetRunway,
  calendarTicks,
} from "../account-budget-charts.ts";
import { useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { setup } from "./health-case.ts";

useDocument();

test("the Accounts runway legend names every band the runway can draw", () => {
  const legend = budgetLegend();
  const entries = [
    ...legend.querySelectorAll<HTMLElement>(":scope > span"),
  ].map((entry) => ({
    swatch: entry.querySelector("i")?.className ?? "",
    text: entry.textContent,
  }));
  expect(entries).toEqual([
    { swatch: "budget-band", text: "Budget lasts" },
    { swatch: "budget-gap", text: "Budget gap" },
    { swatch: "budget-after-reset", text: "After reset" },
    { swatch: "budget-provisional", text: "Too early to forecast" },
    { swatch: "budget-reset-mark", text: "Reset" },
  ]);

  const ticks = calendarTicks(NOW);
  const hour = 3_600_000;
  const drawn = new Set<string>();
  for (const reset of [null, NOW + 2 * hour, NOW + 2 * 24 * hour])
    for (const gaps of [
      [],
      [{ starts: NOW + hour, ends: NOW + 3 * hour, observedUntil: null }],
      [{ starts: NOW, ends: NOW + hour, observedUntil: NOW + hour }],
    ])
      for (const forecast of [false, true])
        for (const newWindow of [false, true]) {
          const runway = budgetRunway(ticks, NOW, {
            reset,
            gaps,
            forecast,
            newWindow,
          });
          for (const edge of runway.querySelectorAll("i"))
            if (edge.className !== "budget-tick") drawn.add(edge.className);
        }
  expect([...drawn].toSorted()).toEqual(
    entries.map((entry) => entry.swatch).toSorted(),
  );
});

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
  document.body.append(view.fleet.root);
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
    expect(rows[1]?.textContent).toContain("8m old");
    expect(rows[1]?.querySelector(".budget-band, .budget-gap")).toBeNull();
    const detail = rows[1]?.closest("details");
    if (!detail) throw new Error("account has no disclosure");
    detail.open = true;
    expect(detail.textContent).toContain(
      "Jig keeps 10% in reserve for other work.",
    );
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
    expect(retained).toBe(detail);
    expect(retained?.textContent).toContain("Team Claude");
    expect(document.activeElement).toBe(rows[1] ?? null);
    expect(view.fleet.root.querySelectorAll(".account-budget summary")[1]).toBe(
      rows[1],
    );
    expect(retained?.textContent).toContain("Reset unknown");
  } finally {
    view.fleet.root.remove();
    view.fleet.dispose();
  }
});

test("accounts at their limit show the hold in the summary", async () => {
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
    expect(rows[0]).toContain("Limit reached");
    expect(rows[1]).toContain("Limit reached");
    expect(rows[1]).toContain("12% left");
    expect(rows[2]).toContain("Not reported");
  } finally {
    view.fleet.dispose();
  }
});

test("Accounts order the initial measured rows by highest applicable usage", async () => {
  const view = setup({
    fleetScope: "all",
    health: {
      accounts: [
        {
          ...subscription,
          name: "Alpha",
          readAtMs: NOW,
          windows: subscription.windows.flatMap((window) => [
            { ...window, usedPercent: 20 },
            { ...window, name: "weekly", usedPercent: 99, applies: false },
          ]),
        },
        { ...subscription, name: "Zeta", readAtMs: NOW },
      ],
    },
  });
  try {
    await view.settled();
    expect(
      [...view.fleet.root.querySelectorAll(".budget-name")].map(
        (name) => name.textContent,
      ),
    ).toEqual(["Zeta", "Alpha"]);
  } finally {
    view.fleet.dispose();
  }
});

test("an account without a figure says why, and a figure says how old it is", async () => {
  const none = { ...gateway, limitUntilMs: null };
  const view = setup({
    fleetScope: "all",
    health: {
      accounts: [
        { ...subscription, name: "A", readAtMs: NOW - 120_000 },
        { ...none, name: "B", noReading: "no-limit-published" },
        {
          ...none,
          name: "C",
          provider: "anthropic",
          noReading: "not-permitted",
        },
        { ...none, name: "D", noReading: "a-later-code" },
      ],
    },
  });
  try {
    await view.settled();
    const rows = [
      ...view.fleet.root.querySelectorAll<HTMLElement>(".account-budget"),
    ].map((row) => ({
      row: row.querySelector("summary")?.textContent ?? "",
      all: row.textContent ?? "",
    }));
    expect(rows[0]?.row).toContain("12% left");
    expect(rows[0]?.all).toContain("Read 2m ago.");
    expect(rows[1]?.row).toContain("Usage unavailable");
    expect(rows[1]?.all).toContain("full sign-in");
    expect(rows[2]?.row).toContain("Not reported");
    expect(rows[3]?.row).toContain("No limit to show");
    expect(rows[3]?.all).toContain("This flat plan");
    for (const { all } of rows.slice(1)) expect(all).not.toMatch(/unknown/i);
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

test("capacity wait banner names what waits and what account or limit it waits for", async () => {
  const view = setup({
    fleetScope: "all",
    health: {
      accounts: [gateway, subscription],
      capacityWaitUntilMs: NOW + 2 * 3_600_000,
      capacityWait: {
        items: 1,
        repositories: ["sample/widgets"],
        accounts: ["Spent"],
      },
    },
  });
  try {
    await view.settled();
    expect(view.text()).toContain(
      "1 item in sample/widgets waits for Spent to reset (in 2 hours).",
    );
    view.change(
      {},
      {
        capacityWaitUntilMs: NOW + 2 * 3_600_000,
        capacityWait: {
          items: 2,
          repositories: ["sample/widgets"],
          accounts: ["Spent", "Team Claude"],
        },
      },
    );
    expect(view.text()).toContain(
      "2 items in sample/widgets wait for Spent and Team Claude to reset (earliest in 2 hours).",
    );
  } finally {
    view.fleet.dispose();
  }
  const narrow = setup({
    fleetScope: "none",
    health: {
      accounts: [gateway, subscription],
      capacityWaitUntilMs: NOW + 2 * 3_600_000,
      capacityWait: { items: 1, repositories: ["sample/widgets"] },
    },
  });
  try {
    await narrow.settled();
    expect(narrow.text()).toContain(
      "1 item in sample/widgets waits for account limits to reset (earliest in 2 hours).",
    );
    expect(narrow.text()).not.toContain("Team Claude");
    expect(narrow.text()).not.toContain("Gateway");
  } finally {
    narrow.fleet.dispose();
  }
});

test("Health shows one mark per provider in the rows and in its sentences", async () => {
  const view = setup({
    fleetScope: "all",
    health: {
      accounts: [
        gateway,
        { ...gateway, name: "Second Gateway" },
        { ...subscription, readAtMs: NOW },
      ],
      capacityWaitUntilMs: NOW + 3_600_000,
      capacityWait: {
        items: 1,
        repositories: ["sample/widgets"],
        accounts: ["Gateway", "Team Claude", "Unlisted"],
      },
    },
  });
  try {
    await view.settled();
    const marks = (within: string) =>
      [...view.fleet.root.querySelectorAll(`${within} .provider-mark`)].map(
        (mark) => [
          mark.getAttribute("data-letters"),
          mark.parentElement?.textContent,
        ],
      );
    expect(marks("summary").toSorted()).toEqual([
      ["A", "Team Claude"],
      ["OS", "Gateway"],
      ["OS", "Second Gateway"],
    ]);
    expect(marks(".notice")).toEqual([["OS", "Gateway"]]);
    expect(marks(".budget-highlights")).toEqual([
      ["A", "Team Claude"],
      ["OS", "Gateway"],
    ]);
    expect(view.text()).toContain("for Gateway and 2 other accounts to reset");
  } finally {
    view.fleet.dispose();
  }
});

test("a projected crossing is presented as an estimate until it is observed", async () => {
  const account = {
    ...subscription,
    readAtMs: NOW - 180_000,
    windows: [
      {
        name: "short",
        durationMs: 18_000_000,
        usedPercent: 90,
        reservePercent: 9,
        resetsAtMs: NOW + 3_600_000,
      },
    ],
  } satisfies AccountBudget;
  const view = setup({ fleetScope: "all", health: { accounts: [account] } });
  try {
    await view.settled();
    expect(view.text()).toContain("is forecast to regain budget first");
    expect(view.text()).toContain("May be at reserve now");
  } finally {
    view.fleet.dispose();
  }
});

test("an OpenCode Go account names its monthly window and when each resets", async () => {
  const go: AccountBudget = {
    name: "Go",
    provider: "opencode",
    shared: true,
    readAtMs: NOW - 60_000,
    limitUntilMs: null,
    windows: [
      {
        name: "weekly",
        usedPercent: 40,
        reservePercent: 30,
        resetsAtMs: NOW + 50 * 3_600_000,
        durationMs: 7 * 86_400_000,
      },
      {
        name: "monthly",
        usedPercent: 12,
        reservePercent: null,
        resetsAtMs: NOW + 400 * 3_600_000,
      },
    ],
  };
  const view = setup({ fleetScope: "all", health: { accounts: [go] } });
  try {
    await view.settled();
    const detail = view.fleet.root.querySelector<HTMLDetailsElement>(
      "details.account-budget",
    );
    if (!detail) throw new Error("account has no disclosure");
    detail.open = true;
    const windows = [...detail.querySelectorAll(".budget-window")].map(
      (window) => window.textContent ?? "",
    );
    expect(windows).toHaveLength(2);
    expect(windows[0]).toContain("Weekly limit");
    expect(windows[1]).toContain("Monthly limit");
    expect(windows[1]).toContain("88% left");
    expect(windows[1]).toContain("Resets");
    expect(windows[1]).not.toContain("Short limit");
  } finally {
    view.fleet.dispose();
  }
});
