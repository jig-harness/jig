/**
 * The bounds between `max_per_account` and `reserve_for_workers`: a zero cap
 * holds the account and keeps a positive reservation, while a reservation
 * above a positive cap is refused.
 */
import { describe, expect, it } from "bun:test";
import { parseMachineFileText } from "../../../packages/harness/src/shared/machine-file/config.ts";

function reserveLine(reserve: string | undefined): string {
  return reserve === undefined ? "" : `\n    reserve_for_workers: ${reserve}`;
}

function subscription(max: number, reserve?: string): string {
  return `accounts:
  - name: work
    vendor: claude
    config_dir: /config/work
    identity: work@example.invalid
    max_per_account: ${max}${reserveLine(reserve)}
`;
}

function provider(max: number, reserve?: string): string {
  return `credential_command: [/bin/true]
accounts:
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00" }
    max_per_account: ${max}${reserveLine(reserve)}
`;
}

describe("reserve_for_workers against max_per_account", () => {
  for (const [label, text] of [
    ["a subscription account", subscription(0, "2")],
    ["a provider account", provider(0, "2")],
  ] as const) {
    it(`accepts a positive reserve under a zero cap on ${label}`, () => {
      const read = parseMachineFileText(text, "/machine/dispatch.yaml");
      if (!read.ok) throw new Error(read.failure.reason);
      expect(read.value.accounts[0]?.maxPerAccount).toBe(0);
      expect(read.value.accounts[0]?.reserveForWorkers).toBe(2);
    });
  }

  for (const [value, max] of [
    [-1, 4],
    ['"2"', 4],
    [2.5, 4],
    [null, 4],
    [3, 2],
  ] as const) {
    it(`refuses reserve_for_workers ${String(value)} with max_per_account ${max}`, () => {
      const read = parseMachineFileText(
        subscription(max, String(value)),
        "/machine/dispatch.yaml",
      );
      expect(read.ok).toBe(false);
      if (!read.ok)
        expect(read.failure.reason).toContain("reserve_for_workers");
    });
  }

  it("refuses a reserve above the default cap when max_per_account is absent", () => {
    const read = parseMachineFileText(
      `accounts:
  - name: work
    vendor: claude
    config_dir: /config/work
    identity: work@example.invalid
    reserve_for_workers: 3
`,
      "/machine/dispatch.yaml",
    );
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.failure.reason).toContain("reserve_for_workers");
  });
});
