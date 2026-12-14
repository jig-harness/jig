/**
 * An account's session listing that reached its bound (`listSessionFiles`):
 * files past it were not listed, so the account's sessions and the totals
 * they feed are a floor, never an exact count.
 */
import { afterEach, expect, it } from "bun:test";
import {
  type AgentHarness,
  registerHarness,
} from "../../shared/agent-harness/index.ts";
import { ok } from "../../shared/outcome.ts";
import { listSessionFiles } from "../lib/capacity-sessions.ts";
import { UnreadLog, type UnreadItem } from "../lib/capacity-unread.ts";
import type { MachineAccount } from "../lib/machine-config.ts";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const WINDOW = { sinceMs: NOW - 7 * 24 * 3_600_000, untilMs: NOW };
const NAME = "truncating-harness";

let unregister: (() => void) | null = null;
afterEach(() => {
  unregister?.();
  unregister = null;
});

/** A harness whose session listing stops at its bound, registered for one test. */
function truncating(truncated: boolean): AgentHarness {
  return {
    name: NAME,
    capabilities: { telemetry: true },
    telemetry: {
      sessionFiles: () => ok({ files: [], unread: [], truncated }),
    },
  } as unknown as AgentHarness;
}

function account(): MachineAccount {
  return {
    name: "truncated",
    vendor: NAME,
    configDir: "/accounts/truncated",
  } as unknown as MachineAccount;
}

it("marks a listing that reached its bound unread and partial", () => {
  const items: UnreadItem[] = [];
  unregister = registerHarness(truncating(true));
  const unread = new UnreadLog((item) => items.push(item));
  const listed = listSessionFiles(
    [account()],
    new Map([["truncated", "truncated"]]),
    WINDOW,
    unread,
  );
  expect(listed.gaps.get("truncated")).toBe("truncated");
  expect(listed.partial.has("truncated")).toBe(true);
  expect(unread.counts.sessionFiles).toBe(1);
  expect(items).toEqual([
    {
      kind: "sessionFiles",
      path: "/accounts/truncated",
      cause:
        "its session listing reached its bound, so files past it were not listed",
    },
  ]);
});

it("leaves a listing that read to its end exact", () => {
  const unread = new UnreadLog();
  unregister = registerHarness(truncating(false));
  const listed = listSessionFiles(
    [account()],
    new Map([["truncated", "truncated"]]),
    WINDOW,
    unread,
  );
  expect(listed.gaps.get("truncated")).toBeNull();
  expect(listed.partial.has("truncated")).toBe(false);
  expect(unread.counts.sessionFiles).toBe(0);
});
