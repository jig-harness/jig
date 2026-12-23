// Scope: which entries of a Linear issue's history prove that a claim's own
// write changed a field, and which show a person's change.
import { expect, test } from "bun:test";
import { claimVerdict } from "./linear-claim-history.ts";

const SINCE = 1_000_000;
const seen = { stateId: "st-todo", assigneeId: null };
const intent = {
  toId: "st-progress",
  viewerId: "user-bot",
  sinceMs: SINCE,
  seen,
};
const entry = (
  createdAtMs: number,
  actorId: string | null,
  toStateId = "st-progress",
) => ({
  createdAtMs,
  actorId,
  touchesState: true,
  touchesAssignee: false,
  toStateId,
  toAssigneeId: null,
});
const history = (...entries: ReturnType<typeof entry>[]) => ({
  updatedAtMs: SINCE + 5_000,
  entries,
  hasNextPage: false,
});
const unanswered = (...entries: ReturnType<typeof entry>[]) =>
  claimVerdict(
    history(...entries),
    { stateId: intent },
    ["stateId"],
    ["stateId"],
  ).stateId;

test("an entry of the host's user from before the claim's last read does not count", () => {
  expect(unanswered(entry(SINCE - 1, "user-bot"))).toBe("unknown");
  expect(unanswered(entry(SINCE, "user-bot"))).toBe("unknown");
  expect(unanswered(entry(SINCE + 1, "user-bot"))).toBe("mine");
});

test("a change of a claimed field by anybody else since the read keeps that field", () => {
  const person = { ...entry(SINCE + 2, "user-p"), touchesState: false };
  const assigned = { ...person, touchesAssignee: true };
  expect(unanswered(person, entry(SINCE + 1, "user-bot"))).toBe("mine");
  expect(
    unanswered(entry(SINCE + 2, "user-p"), entry(SINCE + 1, "user-bot")),
  ).toBe("person");
  const both = claimVerdict(
    history(assigned, entry(SINCE + 1, "user-bot")),
    { stateId: intent },
    ["stateId", "assigneeId"],
    ["stateId"],
  );
  expect(both).toEqual({ stateId: "mine", assigneeId: "person" });
});

test("a person's change in the same millisecond as the read counts unless the read showed it", () => {
  const away = entry(SINCE, "user-p", "st-review");
  const shown = entry(SINCE, "user-p", "st-todo");
  expect(unanswered(away, entry(SINCE + 1, "user-bot"))).toBe("person");
  expect(unanswered(shown, entry(SINCE + 1, "user-bot"))).toBe("mine");
});

test("a field with a mutation answer needs no entry of its own", () => {
  expect(
    claimVerdict(history(), { stateId: intent }, ["stateId"], []).stateId,
  ).toBe("mine");
});

test("a page that may not reach back to the first intent tells nothing, also with an answer", () => {
  const others = Array.from({ length: 50 }, (_, n) => ({
    ...entry(SINCE + 10 + n, "user-p"),
    touchesState: false,
  }));
  const cut = { ...history(...others), hasNextPage: true };
  expect(claimVerdict(cut, { stateId: intent }, ["stateId"], []).stateId).toBe(
    "unknown",
  );
});

test("a history answer without its page information counts as one with more pages", async () => {
  const { readClaimHistory } = await import("./linear-claim-history.ts");
  const read = await readClaimHistory(
    async () => ({
      status: 200,
      hasErrors: false,
      data: {
        organization: { id: "org" },
        team: {
          id: "team",
          issues: {
            nodes: [
              {
                id: "issue",
                updatedAt: "2026-12-20T10:00:00.000Z",
                history: { nodes: [] },
              },
            ],
          },
        },
      },
    }),
    "org",
    "team",
    "issue",
  );
  expect(read.hasNextPage).toBe(true);
});
