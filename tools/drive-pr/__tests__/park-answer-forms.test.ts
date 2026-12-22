import { describe, expect, it } from "bun:test";
import type { ParkedItem } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { parkAnswers } from "../../../packages/harness/src/skills/drive-pr/lib/driver/rearm.ts";
import { parseThreadComments } from "../../../packages/harness/src/skills/drive-pr/lib/driver/park-answers.ts";
import {
  threadComments,
  verifyParkComments,
} from "../../../packages/harness/src/skills/drive-pr/lib/thread-comments.ts";
import { repositoryAuthorTrust } from "../../../packages/harness/src/shared/trusted-authors.ts";
import { humanVerdictNotice } from "../../../packages/harness/src/skills/drive-pr/lib/driver/human-answer-notice.ts";
import { redactStrings } from "../../../plugin/shared/redact.ts";
import { outboundFailure } from "../../../plugin/shared/outbound/failure.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { renderParkedDecision } from "../../../plugin/shared/decisions/park.ts";

const item: ParkedItem = {
  key: "PRRT_a",
  kind: "thread",
  reason: "Keep it?",
  round: 1,
  at: "2026-11-10T10:00:00Z",
  decision: {
    schema: "parked-decision/v1",
    class: "scope",
    call: {
      id: "a",
      question: "Keep it?",
      recommended: "a",
      why: "The flag remains useful",
      options: [
        {
          id: "a",
          name: "Keep",
          summary: "Notify alice@example.test",
          pay: ["Carry it"],
        },
        { id: "b", name: "Remove", summary: "Delete it", pay: ["Lose it"] },
      ],
    },
    steps: [],
    alreadyDone: "Checked the flag",
  },
};
const refusal = (reason: string) => ({
  ok: false as const,
  failure: outboundFailure("invalid", reason),
});
const comment = (
  body: string,
  author = "alice",
  at = "2026-11-10T11:00:00Z",
) => ({
  author,
  association: "OWNER",
  authorRepositoryWriter: true,
  at,
  url: `https://example.test/${author}`,
  body,
});
const conversation = (
  body: string,
  author = "alice",
  at = "2026-11-10T11:00:00Z",
  updated_at?: string,
) => ({
  user: { login: author },
  author_association: "OWNER",
  authorRepositoryWriter: true,
  created_at: at,
  ...(updated_at === undefined ? {} : { updated_at }),
  html_url: `https://example.test/${author}`,
  body,
});

describe("one park interpretation for local state and the published ledger", () => {
  it("keeps old unsafe option names free on both sides of ledger redaction", async () => {
    const unsafe = structuredClone(item);
    if (unsafe.decision === undefined)
      throw new Error("fixture decision missing");
    const first = unsafe.decision.call.options[0];
    if (first === undefined) throw new Error("fixture option missing");
    first.name = "Notify alice@example.test";
    for (const framing of [unsafe, redactStrings(unsafe)]) {
      for (const text of [
        "approve",
        "choose Notify alice@example.test",
        "choose Notify <redacted>",
      ]) {
        const result = await parkAnswers(
          12,
          [framing],
          "example/repo",
          [conversation(`answer PRRT_a: ${text}`)],
          { threadComments: async () => [] },
        );
        if ("unreadable" in result) throw new Error("fixture unreadable");
        expect(result.answered[0]?.answers[0]?.choice).toBeUndefined();
      }
    }
    first.name = "KEEP";
    const second = unsafe.decision.call.options[1];
    if (second === undefined) throw new Error("fixture option missing");
    second.name = "Keep.";
    const result = await parkAnswers(
      12,
      [unsafe],
      "example/repo",
      [conversation("answer PRRT_a: approve")],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered[0]?.answers[0]?.choice).toBeUndefined();
  });

  it("retains a legacy framed decision's changes and costs after interpreting approval", async () => {
    if (item.decision === undefined)
      throw new Error("fixture decision missing");
    const { decision, ...rest } = item;
    const legacy: ParkedItem = {
      ...rest,
      class: decision.class,
      record: renderParkedDecision(decision),
    };
    const result = await parkAnswers(
      12,
      [legacy],
      "example/repo",
      [conversation("answer PRRT_a: approve")],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered[0]?.answers[0]?.choice?.option).toBe("Keep");
    expect(result.answered[0]?.decision?.call.options[0]).toMatchObject({
      name: "Keep",
      summary: "Notify alice@example.test",
      pay: ["Carry it"],
    });
  });

  it("retains a selected decision for the pass and uses edits to select the person's last word", async () => {
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [
        conversation(
          "answer PRRT_a: approve",
          "alice",
          "2026-11-10T09:00:00Z",
          "2026-11-10T13:00:00Z",
        ),
      ],
      {
        threadComments: async () => [
          comment("choose Remove", "ALICE", "2026-11-10T12:00:00Z"),
        ],
      },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered[0]).toMatchObject({
      key: item.key,
      decision: item.decision,
      answers: [
        {
          author: "alice",
          at: "2026-11-10T13:00:00Z",
          choice: { option: "Keep", form: "approve", recommended: true },
          bodyHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      ],
    });
    const notice = humanVerdictNotice(result.answered, "/kept/answers.json");
    expect(notice).toContain("@alice chose **Keep** (the recommended option)");
    expect(notice).toContain("Notify alice@example.test");
  });

  it("requires every source even when the readable half contains an answer", async () => {
    const failure = outboundFailure("invalid", "the history is incomplete");
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [conversation("answer PRRT_a: approve")],
      { threadComments: async () => ({ ok: false, failure }) },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered).toEqual([]);
    expect(result.waiting).toEqual([item]);
    expect(result.unread).toEqual([item]);
    expect(result.unreadReasons).toEqual(
      new Map([[item.key, "the history is incomplete"]]),
    );
    expect(result.responded).toEqual([item]);
  });

  it("keeps a resolved thread parked when it carries a condition without an answer", async () => {
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [conversation("note PRRT_a: only after the migration")],
      {
        threadComments: async () => ok({ comments: [], isResolved: true }),
      },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.waiting).toEqual([item]);
    expect(result.notes).toMatchObject([
      { author: "alice", note: "only after the migration" },
    ]);
  });

  it("leaves an item unread while a would-be answer's author is unverified", async () => {
    const result = await parkAnswers(12, [item], "example/repo", [], {
      threadComments: async () =>
        ok({
          comments: [
            comment("approve"),
            {
              ...comment("choose Remove", "bob"),
              authorRepositoryWriter: null,
            },
          ],
          isResolved: false,
        }),
    });
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered).toEqual([]);
    expect(result.unread).toEqual([item]);
    expect(result.unreadReasons).toEqual(
      new Map([
        [
          item.key,
          "an answer's author could not be verified as a repository writer",
        ],
      ]),
    );
  });

  it("names an unknown park time as the reason an item stays unread", async () => {
    const { at: _at, ...undated } = item;
    const result = await parkAnswers(12, [undated], "example/repo", [], {
      threadComments: async () => ok({ comments: [], isResolved: false }),
    });
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.unread).toEqual([undated]);
    expect(result.unreadReasons).toEqual(
      new Map([[item.key, "its park time is unknown"]]),
    );
  });

  it("asks nothing once the deadline has passed before the thread read", async () => {
    expect(await threadComments("PRRT_a", 0, "example/repo")).toEqual({
      ok: false,
      failure: outboundFailure(
        "unreachable",
        "the deadline passed before the thread was asked for",
      ),
    });
  });

  it("keeps a verified answer usable beside an unreadable GitHub App comment", async () => {
    const result = await parkAnswers(12, [item], "example/repo", [], {
      threadComments: async () =>
        ok({
          comments: [
            comment("approve"),
            {
              ...comment("choose Remove", "review"),
              authorAccountType: "Bot",
              authorRepositoryWriter: null,
            },
          ],
          isResolved: false,
        }),
    });
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered).toHaveLength(1);
    expect(result.unread).toEqual([]);
  });

  it("refuses a thread history containing a malformed comment node", () => {
    expect(
      parseThreadComments({
        data: {
          node: {
            isResolved: true,
            comments: {
              pageInfo: { hasNextPage: false },
              nodes: [{ body: "missing identity fields" }],
            },
          },
        },
      }),
    ).toEqual(refusal("comment 1 of the thread is malformed"));
  });

  it("tells an incomplete history, a misaddressed thread and an absent one apart", () => {
    const answer = (repository: string, hasNextPage: boolean) => ({
      data: {
        node: {
          repository: { nameWithOwner: repository },
          comments: { pageInfo: { hasNextPage }, nodes: [] },
        },
      },
    });
    const read = (value: unknown) => parseThreadComments(value, "example/repo");
    expect(read(answer("Example/Repo", false)).ok).toBe(true);
    expect(read(answer("example/repo", true))).toEqual(
      refusal(
        "the thread has more comments than one page holds, so its history is incomplete",
      ),
    );
    expect(read(answer("example/other", true))).toEqual(
      refusal("the thread belongs to example/other, not example/repo"),
    );
    expect(read({ data: { node: {} } })).toEqual(
      refusal("the thread did not say which repository it belongs to"),
    );
    expect(read({ data: { node: null } })).toEqual(
      refusal("the answer holds no review thread"),
    );
  });

  it("refuses a whole-looking thread beside GraphQL errors, keeping their text and class", () => {
    const data = {
      node: { comments: { pageInfo: { hasNextPage: false }, nodes: [] } },
    };
    const read = (errors: unknown) => parseThreadComments({ data, errors });
    expect(
      read([
        { type: "FORBIDDEN", message: "Resource not\naccessible" },
        { message: "Second" },
      ]),
    ).toEqual({
      ok: false,
      failure: {
        code: "unauthorized",
        reason: "GitHub GraphQL: Resource not accessible; Second",
      },
    });
    expect(read([{}])).toEqual(
      refusal("GitHub GraphQL: the answer carries errors"),
    );
    expect(read([]).ok).toBe(true);
  });

  it("skips writer lookups for bot accounts in the full thread listing", async () => {
    const node = {
      url: "https://example.test/c",
      authorAssociation: "NONE",
      createdAt: "2026-11-10T10:00:00Z",
      body: "answer PRRT_a: approve",
    };
    const thread = parseThreadComments({
      data: {
        node: {
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              { ...node, author: { login: "review", __typename: "Bot" } },
              { ...node, author: { login: "owner", __typename: "Bot" } },
              { ...node, author: { login: "alice", __typename: "User" } },
              { ...node, author: { login: "legacy" } },
            ],
          },
        },
      },
    });
    if (!thread.ok) throw new Error("fixture thread unreadable");
    const lookedUp: string[] = [];
    const trust = repositoryAuthorTrust("example/repo", {
      readPermission: async (_repo, login) => {
        lookedUp.push(login);
        return "write";
      },
      permissionStore: null,
    });
    const comments = await verifyParkComments(
      thread.value.comments,
      trust,
      "owner[bot]",
    );
    expect(comments.map((comment) => comment.authorRepositoryWriter)).toEqual([
      null,
      true,
      true,
      true,
    ]);
    expect(lookedUp).toEqual(["alice", "legacy"]);
  });

  it("refuses a thread history with an unparseable timestamp", () => {
    const read = (
      lastEditedAt: string | null,
      createdAt = "2026-11-10T10:00:00Z",
    ) =>
      parseThreadComments({
        data: {
          node: {
            isResolved: true,
            comments: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  url: "https://example.test/c",
                  author: { login: "alice" },
                  authorAssociation: "OWNER",
                  createdAt,
                  lastEditedAt,
                  body: "answer PRRT_a: approve",
                },
              ],
            },
          },
        },
      });
    const malformed = refusal("comment 1 of the thread is malformed");
    expect(read(null).ok).toBe(true);
    expect(read("not a time")).toEqual(malformed);
    expect(read(null, "garbage")).toEqual(malformed);
  });

  it("keeps a resolved thread parked when its answer evidence is disputed", async () => {
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [
        conversation("answer PRRT_a: approve", "alice"),
        conversation(
          "answer PRRT_a: choose Remove",
          "bob",
          "2026-11-10T12:00:00Z",
        ),
      ],
      {
        threadComments: async () => ok({ comments: [], isResolved: true }),
      },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.waiting).toEqual([item]);
    expect(result.disputed).toHaveLength(1);
  });

  it("keeps a resolved park waiting on an ordinary read", async () => {
    const result = await parkAnswers(12, [item], "example/repo", [], {
      threadComments: async () => ok({ comments: [], isResolved: true }),
    });
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.waiting).toEqual([item]);
  });

  it("leaves disagreements waiting and agrees across raw and redacted decisions", async () => {
    const listing = [
      conversation(
        "> - **Keep** — Changes: Notify <redacted> Costs: Carry it\nanswer PRRT_a: approve",
      ),
    ];
    const read = async (park: ParkedItem) =>
      parkAnswers(12, [park], "example/repo", listing, {
        threadComments: async () => [comment("wait, don't", "bob")],
      });
    const local = await read(item);
    const published = await read(redactStrings(item));
    for (const result of [local, published]) {
      if ("unreadable" in result) throw new Error("fixture unreadable");
      expect(result.answered).toEqual([]);
      expect(result.waiting.map((p) => p.key)).toEqual([item.key]);
      expect(result.responded.map((p) => p.key)).toEqual([item.key]);
      expect(result.disputed[0]?.answers.map((a) => a.choice?.option)).toEqual([
        "Keep",
        undefined,
      ]);
    }
  });

  it("keeps an answered item waiting while another person's condition note stands", async () => {
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [
        conversation("answer PRRT_a: approve"),
        conversation("note PRRT_a: only after the migration", "bob"),
      ],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered).toEqual([]);
    expect(result.waiting).toEqual([item]);
    expect(result.notes).toMatchObject([{ author: "bob" }]);
  });

  it("keeps a note whose time ties its author's answer", async () => {
    const same = "2026-11-10T12:00:00Z";
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [
        conversation("answer PRRT_a: approve", "alice", same),
        conversation("note PRRT_a: after the migration", "alice", same),
      ],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.notes).toMatchObject([{ author: "alice" }]);
  });

  it("settles a note by its author's later answer", async () => {
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [
        conversation(
          "note PRRT_a: after the migration",
          "alice",
          "2026-11-10T11:00:00Z",
        ),
        conversation("answer PRRT_a: approve", "alice", "2026-11-10T12:00:00Z"),
      ],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.notes).toEqual([]);
    expect(result.answered).toHaveLength(1);
  });

  it("keeps notes without answers visible while waiting for a decision", async () => {
    const result = await parkAnswers(
      12,
      [item],
      "example/repo",
      [conversation("note PRRT_a: only after the migration")],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.answered).toEqual([]);
    expect(result.responded).toEqual([]);
    expect(result.notes).toMatchObject([
      { author: "alice", note: "only after the migration" },
    ]);
  });

  it("never clips a chosen name or note while cutting large decisions", async () => {
    const huge = structuredClone(item);
    if (huge.decision === undefined)
      throw new Error("fixture decision missing");
    huge.decision.alreadyDone = "checked ".repeat(3000);
    const note = "after the migration ".repeat(20).trim();
    const result = await parkAnswers(
      12,
      [huge],
      "example/repo",
      [conversation(`answer PRRT_a: approve\nnote PRRT_a: ${note}`)],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    const notice = humanVerdictNotice(result.answered, "/kept/answers.json");
    expect(notice).toContain("@alice chose **Keep**");
    expect(notice).toContain(note);
    expect(notice).toContain("/kept/answers.json");
    expect(notice).toContain("cut; read the rest");
    expect(notice.length).toBeLessThanOrEqual(15_000);
  });

  it("settles two parked items whose keys differ only in letter case without colliding or marking stale", async () => {
    const upper: ParkedItem = {
      ...item,
      key: "PRRT_kwDOExample01AbC4N",
      digest: "aaaaaaaaaaaa",
    };
    const lower: ParkedItem = {
      ...item,
      key: "PRRT_kwDOExample01AbC4n",
      digest: "bbbbbbbbbbbb",
    };
    const result = await parkAnswers(
      12,
      [upper, lower],
      "example/repo",
      [
        conversation(
          "answer PRRT_kwDOExample01AbC4N: approve [aaaaaaaaaaaa]",
          "alice",
          "2026-11-10T11:00:00Z",
        ),
        conversation(
          "answer PRRT_kwDOExample01AbC4n: choose Remove [bbbbbbbbbbbb]",
          "bob",
          "2026-11-10T11:05:00Z",
        ),
      ],
      { threadComments: async () => [] },
    );
    if ("unreadable" in result) throw new Error("fixture unreadable");
    expect(result.waiting).toEqual([]);
    expect(result.stale).toEqual([]);
    expect(result.disputed).toEqual([]);
    expect(result.answered).toHaveLength(2);
    expect(result.answered.find((v) => v.key === upper.key)?.answers).toEqual([
      expect.objectContaining({
        digest: "aaaaaaaaaaaa",
        choice: expect.objectContaining({
          option: "Keep",
          digest: "aaaaaaaaaaaa",
        }),
      }),
    ]);
    expect(result.answered.find((v) => v.key === lower.key)?.answers).toEqual([
      expect.objectContaining({
        digest: "bbbbbbbbbbbb",
        choice: expect.objectContaining({
          option: "Remove",
          digest: "bbbbbbbbbbbb",
        }),
      }),
    ]);
  });
});
