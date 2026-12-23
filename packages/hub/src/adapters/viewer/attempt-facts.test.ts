// Scope: what a row says of a repair round, and that the command its owner needs
// fits a row's reason.
import { expect, test } from "bun:test";
import type { WorkItem } from "../../storage/index.ts";
import { attemptText, repairText } from "./attempt-facts.ts";

const round = (
  model: string,
  publication?: NonNullable<WorkItem["attempt"]>["publication"],
) =>
  ({
    item: { kind: "pull" },
    controls: [],
    attempt: {
      number: 5,
      hostId: "host",
      leaseExpiresAtMs: 60_000,
      terminal: null,
      model,
      ...(publication ? { publication } : {}),
    },
  }) as unknown as WorkItem;

test("a repair round names its agent to whoever may see the host", () => {
  const work = round("gpt-6.2-sol");
  expect(attemptText(work, 0, true)).toEqual([
    "Repairing: round 5 of 5 (Codex, gpt-6.2-sol) is running; its lease ends at 1970-01-01T00:01:00Z.",
  ]);
  expect(attemptText(work, 0, false)).toEqual([
    "Repairing: round 5 of 5 is running.",
  ]);
});

test("the command that approves a round fits beside a long model's name", () => {
  const approvalId = "0123456789abcdef01234567";
  const work = round("claude-haiku-5-5-20251201", {
    state: "waiting",
    approvalId,
  });
  const text = attemptText(work, 0, true).join(" ");
  expect(text).toContain(`main.js approve ${approvalId} `);
  expect(text.length).toBeLessThanOrEqual(256);
});

test("names Antigravity for gemini models", () => {
  const work = round("gemini-4-neon-high");
  expect(attemptText(work, 0, true)).toEqual([
    "Repairing: round 5 of 5 (Antigravity, gemini-4-neon-high) is running; its lease ends at 1970-01-01T00:01:00Z.",
  ]);
});

test("names OpenCode for provider/model slugs", () => {
  const work = round("example-provider/model-1");
  expect(attemptText(work, 0, true)).toEqual([
    "Repairing: round 5 of 5 (OpenCode, example-provider/model-1) is running; its lease ends at 1970-01-01T00:01:00Z.",
  ]);
});

test("a taken-over pull request says why it holds a repair place", () => {
  const held = (place: NonNullable<WorkItem["repair"]>["place"]) =>
    repairText({
      item: { kind: "pull" },
      controls: [],
      repair: { rounds: 1, decision: { kind: "none" }, place },
    } as unknown as WorkItem);
  expect(held("attempt")).toEqual([
    "Its running attempt holds one of the repair places.",
  ]);
  expect(held("checks")).toEqual([
    "The checks of its head hold one of the repair places while they run.",
  ]);
  expect(held("round")).toEqual([
    "Its due repair round holds one of the repair places.",
  ]);
  expect(held("read")).toEqual([
    "Its last read is recent enough to still show a due round, so it holds one of the repair places.",
  ]);
  expect(
    repairText({
      item: { kind: "pull" },
      controls: [],
      repair: { rounds: 1, decision: { kind: "none" } },
    } as unknown as WorkItem),
  ).toEqual([]);
});
