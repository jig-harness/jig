import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { LineAccount } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { QuotaWindows } from "./capacity-quota.tsx";

const NOW = Date.parse("2026-11-03T16:47:30.000Z");
const HOUR = 3_600_000;
const CLOCK = { nowMs: NOW, timeZone: "UTC" };

function account(fields: Partial<LineAccount> & { name: string }): LineAccount {
  return {
    vendor: "claude",
    cap: 2,
    held: 0,
    dispatchHeld: 0,
    workerHeld: 0,
    wall: null,
    wallUnrecorded: false,
    notAdmitted: null,
    ...fields,
  } as unknown as LineAccount;
}

/** The card's words, as a reader hears them: no tags, one line. */
function words(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("an account without current quota windows", () => {
  it("says a flat rate has no windows, with a separator before the detail", () => {
    expect(
      words(
        renderToStaticMarkup(
          <QuotaWindows
            account={account({ name: "a", billing: "flat-rate" })}
            clock={CLOCK}
          />,
        ),
      ),
    ).toBe("∞ Flat rate · no quota windows");
  });

  it("does not call a flat rate unlimited when its usage read failed", () => {
    expect(
      words(
        renderToStaticMarkup(
          <QuotaWindows
            account={account({
              name: "a",
              billing: "flat-rate",
              usage: {
                readAt: new Date(NOW - HOUR).toISOString(),
                windows: [],
                failure: {
                  at: new Date(NOW - HOUR).toISOString(),
                  code: "unauthorized",
                  reason: "the key was refused",
                },
              },
            })}
            clock={CLOCK}
          />,
        ),
      ),
    ).toBe("Quota windows unreadable the key was refused");
  });

  it("keeps an unmetered plan's own words for a known absence of windows", () => {
    expect(
      words(
        renderToStaticMarkup(
          <QuotaWindows account={account({ name: "a" })} clock={CLOCK} />,
        ),
      ),
    ).toBe("Quota unmetered");
  });
});
