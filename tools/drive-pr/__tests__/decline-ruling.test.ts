/** The decline rule over facts already read: severity, freshness, and whose word counts. */
import { describe, expect, it } from "bun:test";
import {
  type DeclineComment,
  judgeDecline,
  threadFacts,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/decline-ruling.ts";
import type { ResolutionReceipt } from "../../../packages/harness/src/skills/drive-pr/lib/state/resolution-receipt.ts";
import type { ArbiterRuling } from "../../../packages/harness/src/skills/drive-pr/lib/state/rulings.ts";

const at = (minute: number, second = 0): string =>
  new Date(Date.UTC(2026, 8, 1, 10, minute, second))
    .toISOString()
    .replace(".000", "");

const comment = (over: Partial<DeclineComment> = {}): DeclineComment => ({
  login: "chatgpt-codex-connector",
  type: "Bot",
  body: "",
  url: "https://example.invalid/1",
  at: at(0),
  editedAt: null,
  editor: null,
  person: false,
  ...over,
});
const P1 =
  "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  The token is never checked**\n\nBody.";
const P2 = P1.replaceAll("P1", "P2");

const ruled = (over: Partial<ArbiterRuling> = {}): ArbiterRuling => ({
  key: "T",
  verdict: "rejected",
  humanDecision: false,
  ruledBy: "arbiter",
  contextAt: at(10),
  round: 1,
  at: at(11),
  ...over,
});
const judge = (
  comments: DeclineComment[],
  state: Parameters<typeof judgeDecline>[3] & {
    resolvedParks?: ResolutionReceipt[];
  } = {},
) => judgeDecline(threadFacts(comments), "T", "rejected", state);

describe("the severity of a thread", () => {
  const formats: [string, string, string, string][] = [
    ["chatgpt-codex-connector", P1, P2, "high"],
    [
      "greptile-apps",
      '<a href="#"><img alt="P1" src="https://greptile-static-assets.s3.amazonaws.com/badges/p1.svg?v=7" align="top"></a> **Bug**',
      '<a href="#"><img alt="P2" src="https://greptile-static-assets.s3.amazonaws.com/badges/p2.svg?v=7" align="top"></a> **Bug**',
      "high",
    ],
    [
      "coderabbitai",
      "_🐛 Potential issue_ | _🔴 Critical_ | _⚡ Quick win_\n\nBody.",
      "_🐛 Potential issue_ | _🟡 Minor_ | _⚡ Quick win_\n\nBody.",
      "blocker",
    ],
  ];
  for (const [login, severe, mild, severity] of formats)
    it(`is read from ${login}'s own words, whoever quotes them`, () => {
      const own = threadFacts([comment({ login, body: severe })]);
      expect(own.severity).toBe(severity as typeof own.severity);
      const milder = threadFacts([comment({ login, body: mild })]).severity;
      expect(["medium", "low"]).toContain(milder);
      const stranger = comment({ login: "somebody", body: severe });
      expect(threadFacts([stranger]).severity).toBe("unknown");
    });

  it("ignores a severity quoted below the finding's first block or in a quotation", () => {
    const below = `${P2}\n\n> ${P1.split("\n")[0]}`;
    expect(threadFacts([comment({ body: below })]).severity).toBe("medium");
    for (const quoted of [
      "> **HIGH** — said the other review",
      "The other reviewer called this HIGH.",
    ])
      expect(threadFacts([comment({ body: quoted })]).severity).toBe("unknown");
  });

  it("is the strongest of two findings in one thread, and its age the newest severe one's", () => {
    const facts = threadFacts([
      comment({ body: P2 }),
      comment({ body: P1, at: at(20), url: "https://example.invalid/2" }),
    ]);
    expect(facts).toMatchObject({
      severity: "high",
      url: "https://example.invalid/2",
      since: Date.parse(at(20)),
    });
  });

  it("counts as severe a finding another login edited down, not one its author did", () => {
    const edited = (editor: string | null, body = P2) =>
      threadFacts([comment({ body, editedAt: at(5), editor })]).severity;
    expect(edited("operator")).toBe("edited");
    expect(edited("operator", "Looks fine.")).toBe("edited");
    expect(edited(null)).toBe("edited");
    expect(edited("chatgpt-codex-connector")).toBe("medium");
    const user = { type: "User", body: "Looks fine.", editedAt: at(5) };
    const by = (login: string) =>
      threadFacts([comment({ ...user, login, editor: "operator" })]).severity;
    expect(by("chatgpt-codex-connector")).toBe("edited");
    expect(by("lead")).toBe("unknown");
  });
});

describe("whose word admits a severe decline", () => {
  const severe = comment({ body: P1 });
  const person = (over: Partial<DeclineComment> = {}) =>
    comment({
      login: "lead",
      type: "User",
      body: "**rejected** — intended.",
      at: at(20),
      person: true,
      ...over,
    });

  it("takes an agreeing ruling, by the arbiter or the session", () => {
    for (const ruledBy of ["arbiter", "session"] as const)
      expect(judge([severe], { rulings: [ruled({ ruledBy })] })).toEqual({
        admitted: true,
        ruledBy,
      });
  });

  it("owes a ruling when there is none, or it is stale", () => {
    const stale = {
      none: judge([severe]),
      "edited finding": judge(
        [comment({ body: P1, editedAt: at(10), editor: severe.login })],
        { rulings: [ruled()] },
      ),
      "same second": judge([comment({ body: P1, at: at(10) })], {
        rulings: [ruled()],
      }),
      "person after": judge([severe, person({ body: "Why?" })], {
        rulings: [ruled()],
      }),
      "person's edit after": judge(
        [
          severe,
          person({ body: "Why?", at: at(5), editedAt: at(15), editor: "lead" }),
        ],
        { rulings: [ruled()] },
      ),
      "person whose permission is unread": judge(
        [severe, person({ person: null })],
        { rulings: [ruled()] },
      ),
    };
    for (const [name, verdict] of Object.entries(stale))
      expect({ name, ...verdict }).toMatchObject({
        name,
        admitted: false,
        owed: true,
      });
  });

  it("is refused, and owes nothing, on a fresh ruling that disagrees", () => {
    expect(
      judge([severe], { rulings: [ruled({ verdict: "fix-now" })] }),
    ).toMatchObject({ admitted: false, owed: false });
  });

  it("refuses a decline after an unrelated question was answered", () => {
    expect(
      judge([severe], {
        rulings: [],
        resolvedParks: [
          {
            key: "T",
            kind: "thread",
            reason: "Should it wait for the next release?",
            parkedAt: at(1),
            outcome: "answered",
            answers: [
              {
                author: "lead",
                at: at(20),
                url: "https://example.invalid/answer",
                choice: {
                  option: "Decline it",
                  recommended: false,
                  form: "choose",
                },
              },
            ],
            answeredAt: at(20),
            resolvedAt: at(21),
          },
        ],
      }),
    ).toMatchObject({ admitted: false });
  });
});
