import { describe, expect, it } from "bun:test";
import type {
  LineAccount,
  LineUsageWindow,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { glanceOf, glanceQuota, glanceSlots } from "./capacity-glance.ts";

const NOW = Date.parse("2026-11-03T16:47:30.000Z");
const HOUR = 3_600_000;

type AccountFields = Omit<Partial<LineAccount>, "weight" | "workerHeld"> & {
  name: string;
  /** A lease the test leaves unread: the type allows `undefined` only by leaving it out. */
  workerHeld?: number | undefined;
  weight?: LineAccount["weight"] | undefined;
};

function account(fields: AccountFields): LineAccount {
  const built: Record<string, unknown> = {
    vendor: "claude",
    cap: 2,
    held: 0,
    dispatchHeld: 0,
    workerHeld: 0,
    wall: null,
    wallUnrecorded: false,
    notAdmitted: null,
    ...fields,
  };
  // A field the test leaves out is absent from the account, not present as
  // `undefined`, so an unread lease reads as one no snapshot carries.
  for (const [key, value] of Object.entries(built))
    if (value === undefined) delete built[key];
  return built as unknown as LineAccount;
}

function window(
  name: string,
  percent: number | null,
  extra: Partial<LineUsageWindow> = {},
): LineUsageWindow {
  return {
    name,
    status: "ok",
    percent,
    resetsAt: new Date(NOW + HOUR).toISOString(),
    ...extra,
  };
}

function reading(windows: LineUsageWindow[], expiresAt?: string) {
  return {
    readAt: new Date(NOW - HOUR).toISOString(),
    windows,
    failure: null,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

describe("a glance chip's slots", () => {
  it("says the slots held and the cap, with a worker the leases did not read as ?", () => {
    expect(
      glanceSlots(
        account({ name: "a", dispatchHeld: 2, workerHeld: 1, cap: 6 }),
      ),
    ).toBe("2 + 1 / 6");
    expect(
      glanceSlots(
        account({
          name: "b",
          held: 1,
          dispatchHeld: 1,
          workerHeld: undefined,
          cap: 3,
        }),
      ),
    ).toBe("1 + ? / 3");
  });
});

describe("a glance chip's quota", () => {
  it("shows the lowest current window remaining", () => {
    expect(
      glanceQuota(
        account({
          name: "a",
          usage: reading([window("short", 66), window("weekly", 88)]),
        }),
        NOW,
      ),
    ).toBe("12% left");
  });

  it("leaves a window that has reset since, and its expired reading, out of the lowest", () => {
    expect(
      glanceQuota(
        account({
          name: "a",
          usage: reading([
            window("short", 90, {
              resetsAt: new Date(NOW - HOUR).toISOString(),
            }),
            window("weekly", 35),
          ]),
        }),
        NOW,
      ),
    ).toBe("65% left");
    expect(
      glanceQuota(
        account({
          name: "a",
          usage: reading(
            [window("short", 61)],
            new Date(NOW - HOUR).toISOString(),
          ),
        }),
        NOW,
      ),
    ).toBe("quota stale");
  });

  it("says flat rate only for a known absence of windows, and keeps a window it read", () => {
    expect(glanceQuota(account({ name: "a", billing: "flat-rate" }), NOW)).toBe(
      "∞ Flat rate",
    );
    expect(
      glanceQuota(
        account({
          name: "a",
          billing: "flat-rate",
          usage: reading([]),
        }),
        NOW,
      ),
    ).toBe("∞ Flat rate");
    expect(
      glanceQuota(
        account({
          name: "a",
          billing: "flat-rate",
          usage: reading([window("rolling", 61)]),
        }),
        NOW,
      ),
    ).toBe("39% left");
  });

  it("reports a flat-rate plan whose recorded windows are all stale as stale, not unlimited", () => {
    expect(
      glanceQuota(
        account({
          name: "a",
          billing: "flat-rate",
          usage: reading([
            window("rolling", 61, {
              resetsAt: new Date(NOW - HOUR).toISOString(),
            }),
            window("rolling", null, { status: "reset" }),
          ]),
        }),
        NOW,
      ),
    ).toBe("quota stale");
    expect(
      glanceQuota(
        account({
          name: "a",
          billing: "flat-rate",
          usage: reading(
            [window("rolling", 61)],
            new Date(NOW - HOUR).toISOString(),
          ),
        }),
        NOW,
      ),
    ).toBe("quota stale");
  });

  it("names the state that keeps the quota unknown", () => {
    expect(
      glanceQuota(
        account({
          name: "walled",
          wall: { resetAt: new Date(NOW + HOUR).toISOString(), source: "x" },
        }),
        NOW,
      ),
    ).toBe("walled");
    expect(
      glanceQuota(account({ name: "unrecorded", wallUnrecorded: true }), NOW),
    ).toBe("wall not recorded");
    expect(
      glanceQuota(
        account({
          name: "zero",
          notAdmitted: "The routing weight is zero.",
          weight: { configured: 0, effective: 0, reason: "paused" },
        }),
        NOW,
      ),
    ).toBe("not admitted");
    // A weight recorded as unreadable closes admission (`accounts.ts`), so the
    // chip says so rather than showing the account as one that may be picked.
    expect(
      glanceQuota(
        account({
          name: "unrecorded",
          weight: { configured: null, effective: 40, reason: "unrecorded" },
        }),
        NOW,
      ),
    ).toBe("not admitted");
    // A snapshot written before host-local weights takes the default 100: the
    // account is admitted, and the chip keeps its quota words.
    expect(glanceQuota(account({ name: "unweighted" }), NOW)).toBe(
      "quota unmetered",
    );
  });

  it("tells an unmetered subscription, a spend cap and an unreadable reading apart", () => {
    expect(
      glanceQuota(account({ name: "a", billing: "subscription" }), NOW),
    ).toBe("quota unmetered");
    expect(
      glanceQuota(
        account({
          name: "a",
          billing: "pay-per-token",
          spendCap: {
            capMicros: 60_000_000,
            perRunMicros: null,
            spentMicros: 0,
            reservedMicros: 0,
            usedMicros: 0,
            unavailable: false,
            day: "2026-11-03",
            zone: "UTC",
            resetAt: new Date(NOW + HOUR).toISOString(),
          },
        }),
        NOW,
      ),
    ).toBe("spend cap");
    expect(
      glanceQuota(
        account({
          name: "a",
          usage: {
            readAt: null,
            windows: [],
            failure: {
              at: new Date(NOW - HOUR).toISOString(),
              code: "unauthorized",
              reason: "The token is wrong.",
            },
          },
        }),
        NOW,
      ),
    ).toBe("quota unreadable");
  });
});

describe("a glance chip", () => {
  it("names the account and what the chip shows", () => {
    expect(
      glanceOf(
        account({
          name: "dispatch-prime",
          dispatchHeld: 2,
          workerHeld: 1,
          cap: 6,
          usage: reading([window("short", 66), window("weekly", 88)]),
        }),
        NOW,
      ),
    ).toEqual({
      name: "dispatch-prime",
      slots: "2 + 1 / 6",
      quota: "12% left",
    });
  });
});
