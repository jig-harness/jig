// What Claude Code's last result line says of its account when the agent left
// no usable result: a refused sign-in or a reached limit, given as a status or
// only in plain text, and never the vendor's own words.
import { describe, expect, test } from "bun:test";
import { claudeAccountRefusal } from "../../../packages/harness/src/claude-refusal.ts";

const NOW = Date.parse("2026-12-23T14:00:00Z");
const SECRET = "sk-ant-oat01-SECRETSECRETSECRET";

/** One stream-json result line as Claude Code prints it at the end of a run. */
const result = (fields: Record<string, unknown>): string =>
  `${JSON.stringify({ type: "assistant", message: { content: [] } })}\n${JSON.stringify(
    {
      type: "result",
      subtype: "success",
      num_turns: 1,
      ...fields,
    },
  )}\n`;

describe("claudeAccountRefusal", () => {
  test("reads the refusal's status where the line gives one", () => {
    expect(
      claudeAccountRefusal(result({ api_error_status: 401 }), NOW),
    ).toEqual({ kind: "sign-in" });
    for (const status of [402, 429])
      expect(
        claudeAccountRefusal(result({ api_error_status: status }), NOW),
      ).toEqual({ kind: "limit", resetsAtMs: undefined });
  });

  test.each([
    "Invalid API key · Please run /login",
    "Not logged in · Please run /login",
    "OAuth session expired",
    "Authentication required · Sign in again to continue",
    `Invalid sign-in ${SECRET}. Please run /login`,
  ])(
    "takes a plain-text request to sign in as a sign-in problem: %s",
    (text) => {
      expect(
        claudeAccountRefusal(result({ is_error: true, result: text }), NOW),
      ).toEqual({ kind: "sign-in" });
    },
  );

  test("takes a plain-text limit notice as a limit, with the reset it names", () => {
    expect(
      claudeAccountRefusal(
        result({
          is_error: true,
          result: "You've hit your session limit · resets 5pm (UTC)",
        }),
        NOW,
      ),
    ).toEqual({
      kind: "limit",
      resetsAtMs: Date.parse("2026-12-23T17:00:00Z"),
    });
    expect(
      claudeAccountRefusal(
        result({
          is_error: true,
          result: "You’ve hit your weekly limit · resets Dec 27, 9am (UTC)",
        }),
        NOW,
      ),
    ).toEqual({
      kind: "limit",
      resetsAtMs: Date.parse("2026-12-27T09:00:00Z"),
    });
    expect(
      claudeAccountRefusal(
        result({
          is_error: true,
          result: "Claude AI usage limit reached|1798045200",
        }),
        NOW,
      ),
    ).toEqual({ kind: "limit", resetsAtMs: 1798045200_000 });
    expect(
      claudeAccountRefusal(
        result({ is_error: true, result: "Credit balance is too low" }),
        NOW,
      ),
    ).toEqual({ kind: "limit", resetsAtMs: undefined });
  });

  test("a limit notice whose reset it cannot read is still a limit", () => {
    expect(
      claudeAccountRefusal(
        result({
          is_error: true,
          result:
            "You've hit your session limit · resets 5pm (Nowhere/Atlantis)",
        }),
        NOW,
      ),
    ).toEqual({ kind: "limit", resetsAtMs: undefined });
  });

  test.each([
    "I could not finish: the tests need a sign-in. Please run /login in the checkout first, then the usage limit reached its end.",
    "Done. The patch is in the output directory.",
    "",
  ])(
    "says nothing of the account for an agent's own final words: %s",
    (text) => {
      expect(
        claudeAccountRefusal(result({ result: text }), NOW),
      ).toBeUndefined();
    },
  );

  test("reads only the last result line, and nothing without one", () => {
    expect(claudeAccountRefusal("not json\n", NOW)).toBeUndefined();
    expect(
      claudeAccountRefusal(
        `${result({ result: "Not logged in · Please run /login" })}${result({ result: "Done." })}`,
        NOW,
      ),
    ).toBeUndefined();
  });
});
