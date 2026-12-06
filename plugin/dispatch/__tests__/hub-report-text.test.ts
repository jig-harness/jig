/** The terminal report names a failed hub report apart from a hub that is down. */
import { describe, expect, it } from "bun:test";
import { formatReceipt } from "../lib/report.ts";

describe("the text report of the hub report", () => {
  it("names a failed report without calling the hub unavailable", () => {
    const text = formatReceipt(
      {
        runId: "r",
        apply: false,
        repos: [],
        hubReportFailure: {
          code: "unreachable",
          reason: "the hub did not answer in time",
        },
      } as never,
      "receipt.json",
    );
    expect(text).toContain(
      "hub report failed (unreachable), so it is sent again next tick: the hub did not answer in time",
    );
    expect(text).not.toContain("hub unavailable");
  });
});
