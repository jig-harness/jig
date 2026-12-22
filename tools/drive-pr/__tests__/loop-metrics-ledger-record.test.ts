/** `ledgerRecord` (`loop-metrics.ts`): a damaged ledger is not an absent one. */
import { describe, expect, it } from "bun:test";
import { snapshotFrom } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { ledgerRecord } from "../../../packages/harness/src/skills/drive-pr/loop-metrics.ts";

describe("ledgerRecord", () => {
  it("reads unread when only a malformed ledger comment exists", () => {
    const snapshot = snapshotFrom(
      [
        {
          id: 1,
          login: "me",
          association: "OWNER",
          body: "<!-- drive-pr-ledger -->\nnot a ledger",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      "me",
    );
    expect(ledgerRecord(snapshot)).toEqual({ ledger: null, unread: true });
  });

  it("reads absent when no ledger comment exists", () => {
    expect(ledgerRecord(snapshotFrom([], "me"))).toEqual({
      ledger: null,
      unread: false,
    });
  });
});
