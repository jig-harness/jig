// Scope: which entries of a Linear issue's history prove that a claim's own
// write changed a field.
import { expect, test } from "bun:test";
import { claimVerdict } from "./linear-claim-history.ts";

const SINCE = 1_000_000;
const intent = { toId: "st-progress", viewerId: "user-bot", sinceMs: SINCE };
const entry = (createdAtMs: number, actorId: string | null) => ({
  createdAtMs,
  actorId,
  touchesState: true,
  touchesAssignee: false,
  toStateId: "st-progress",
  toAssigneeId: null,
});
const history = (...entries: ReturnType<typeof entry>[]) => ({
  updatedAtMs: SINCE + 5_000,
  entries,
  hasNextPage: false,
});

test("an entry of the host's user from before the claim's last read does not count", () => {
  const intents = { stateId: intent };
  expect(claimVerdict(history(entry(SINCE - 1, "user-bot")), intents)).toBe(
    "unknown",
  );
  expect(claimVerdict(history(entry(SINCE, "user-bot")), intents)).toBe(
    "unknown",
  );
  expect(claimVerdict(history(entry(SINCE + 1, "user-bot")), intents)).toBe(
    "mine",
  );
});

test("a later change of a claimed field by anybody else keeps the claim", () => {
  const intents = { stateId: intent };
  const person = { ...entry(SINCE + 2, "user-p"), touchesState: false };
  expect(
    claimVerdict(
      history(
        { ...person, touchesAssignee: true },
        entry(SINCE + 1, "user-bot"),
      ),
      intents,
    ),
  ).toBe("person");
  expect(
    claimVerdict(history(person, entry(SINCE + 1, "user-bot")), intents),
  ).toBe("mine");
});
