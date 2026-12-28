// Scope: what answers a severe finding that stands only in the reviewer's
// summary. A decline counts from a person who can write to the repository, a
// fix only for what the reviewer carried along, and an agent's reply never.
import { expect, test } from "bun:test";
import type {
  MergePolicy,
  ReviewPoint,
} from "../../packages/hub/src/core/pull-readiness.ts";
import {
  createReviewPermissionCache,
  type ReviewPermission,
} from "../../packages/hub/src/intake/github-review-permission.ts";
import { withSummaryFindings } from "../../packages/hub/src/intake/github-review-findings.ts";
import { fingerprintOf } from "../../plugin/shared/review-summary/finding-fingerprint.ts";
import { HEAD } from "./hub-intake-fixture.ts";
import { list } from "./hub-read-fixture.ts";

const AT = "2026-12-16T12:00:00Z";
const REVIEWER = { __typename: "Bot", login: "reviewer", databaseId: 77 };
const WRITER = { __typename: "User", login: "writer", databaseId: 42 };
const READER = { __typename: "User", login: "passer-by", databaseId: 43 };
const HELD = {
  fingerprint: "aaaa000011112222",
  path: "src/a.ts",
  line: 12,
  severity: "high",
  comment: "The lock is never released.",
  reason: "beyond-pr",
};
const BULLET =
  "- `src/b.ts:4` — 🔴 **blocker** · 🏷️ category: security — The token is printed.";
const BULLET_ID = fingerprintOf(
  "src/b.ts",
  4,
  BULLET.slice(BULLET.indexOf(" — ") + 3),
);

const POLICY: MergePolicy = {
  revision: null,
  requiredChecks: [],
  reviewerApp: "reviewer",
  reviewerPattern: null,
  reviewWitness: {
    mode: "sticky",
    logins: ["reviewer"],
    requireBot: true,
    stickyMarker: "<!-- ai-code-review",
    shaMarker: "ai-reviewed-sha",
  },
  holdLabels: [],
};

interface Shown {
  readonly body: string;
  readonly author: object;
}
const comment = (body: string, author: object = WRITER): Shown => ({
  body,
  author,
});
const summary = (held: readonly object[], lines: readonly string[] = []) =>
  comment(
    [
      "<!-- ai-code-review -->",
      ...lines,
      `<!-- ai-reviewed-sha: ${HEAD} -->`,
      `<!-- ai-review-backlog: ${Buffer.from(JSON.stringify(held)).toString("base64")} -->`,
    ].join("\n"),
    REVIEWER,
  );
const answer = (outcome: string, marker: string, author: object = WRITER) =>
  comment(
    `**${outcome}** — It is held on purpose.\n\n<!-- drive-pr-addressed: ${marker} -->`,
    author,
  );

/** The findings and points that are left after these comments. */
async function left(
  comments: readonly Shown[],
  policy = POLICY,
  permission?: ReviewPermission,
) {
  const asked: unknown[] = [];
  const pull = {
    headRefOid: HEAD,
    witnessComments: list(
      comments.map((one) => ({ ...one, createdAt: AT, updatedAt: AT })),
    ),
    summaryComments: list(
      comments.map(({ author }, index) => ({
        id: `IC_${index}`,
        createdAt: AT,
        author,
      })),
    ),
  };
  const points: readonly ReviewPoint[] = [];
  const facts = await withSummaryFindings(
    { policy, reviewedHead: true, points },
    pull,
    [],
    [],
    permission ?? {
      startAt: () => 0,
      async read(actor) {
        asked.push(actor?.login);
        return actor?.databaseId === WRITER.databaseId ? 1 : undefined;
      },
    },
  );
  return {
    at: facts.reviewFindings?.map(({ path }) => path) ?? null,
    points: facts.points?.map(({ id }) => id),
    asked,
  };
}

test("a writer's decline answers its own finding and no other", async () => {
  for (const outcome of ["rejected", "wont-fix", "deferred"])
    expect(
      await left([
        summary([HELD], [BULLET]),
        answer(outcome, HELD.fingerprint),
      ]),
    ).toMatchObject({ at: ["src/b.ts"], points: ["IC_0"] });
  expect(
    await left([
      summary([HELD], [BULLET]),
      answer("rejected", HELD.fingerprint),
      answer("wont-fix", BULLET_ID),
    ]),
  ).toMatchObject({ at: [], points: [] });
});

test("nobody without write access answers a finding, and neither does a bot", async () => {
  const both = ["src/a.ts"];
  expect(
    await left([
      summary([HELD]),
      answer("rejected", HELD.fingerprint, READER),
      answer("rejected", HELD.fingerprint, { ...WRITER, __typename: "Bot" }),
      answer("rejected", HELD.fingerprint, REVIEWER),
    ]),
  ).toMatchObject({ at: both, asked: ["passer-by"] });
});

test("the reply an agent wrote does not answer for a person", async () => {
  const reply = answer("rejected", HELD.fingerprint);
  expect(
    await left([
      summary([HELD]),
      { ...reply, body: `${reply.body}\n<!-- jig:reply 1 -->` },
    ]),
  ).toMatchObject({ at: ["src/a.ts"], asked: [] });
});

test("a comment that opens with no outcome is no answer", async () => {
  expect(
    await left([
      summary([HELD]),
      comment(`See <!-- drive-pr-addressed: ${HELD.fingerprint} -->`),
    ]),
  ).toMatchObject({ at: ["src/a.ts"] });
});

test("a fix answers what the reviewer carried along, at its own head only", async () => {
  const fixed = (sha: string) =>
    answer("accepted", `${HELD.fingerprint}@${sha}#2`);
  expect(await left([summary([HELD]), fixed(HEAD)])).toMatchObject({ at: [] });
  expect(await left([summary([HELD]), fixed("8".repeat(40))])).toMatchObject({
    at: ["src/a.ts"],
  });
  // An undated one says nothing about any head.
  expect(
    await left([summary([HELD]), answer("accepted", HELD.fingerprint)]),
  ).toMatchObject({ at: ["src/a.ts"] });
  // The reviewer looked at this head and found it again.
  for (const again of [
    { ...HELD, redetection: "re-detected" },
    { ...HELD, lastConfirmedSha: HEAD },
  ])
    expect(await left([summary([again]), fixed(HEAD)])).toMatchObject({
      at: ["src/a.ts"],
    });
  expect(
    await left([
      summary([], [BULLET]),
      answer("accepted", `${BULLET_ID}@${HEAD}#2`),
    ]),
  ).toMatchObject({ at: ["src/b.ts"] });
});

test("permission is asked only for an answer to an open finding", async () => {
  expect(
    await left([
      summary([HELD]),
      answer("rejected", "bbbb000011112222"),
      comment("Looks fine to me."),
    ]),
  ).toMatchObject({ at: ["src/a.ts"], asked: [] });
  expect(
    await left([summary([]), answer("rejected", HELD.fingerprint)]),
  ).toMatchObject({ at: [], asked: [] });
});

test("answers of others cannot keep a writer's answer unread", async () => {
  const others = Array.from({ length: 9 }, (_, index) =>
    answer("rejected", HELD.fingerprint, {
      ...READER,
      login: `other-${index}`,
      databaseId: 100 + index,
    }),
  );
  const comments = [
    summary([HELD]),
    ...others,
    answer("rejected", HELD.fingerprint),
  ];
  let nowMs = 1_000;
  const permissions = createReviewPermissionCache(() => nowMs);
  const pages = {
    authorityGeneration: 1,
    async page({ variables }: { variables: { login: string } }) {
      const isWriter = variables.login === WRITER.login;
      return {
        ok: true,
        value: {
          data: {
            permission: isWriter ? "write" : "read",
            user: {
              type: "User",
              login: variables.login,
              id: isWriter ? WRITER.databaseId : 1,
            },
          },
        },
      };
    },
  } as unknown as Parameters<typeof permissions>[1];
  const seen: unknown[] = [];
  for (let refresh = 0; refresh < 3; refresh += 1) {
    // A refresh reads the threads' authors too, which are few here.
    permissions("1", pages, 7).startAt(1);
    seen.push(
      (await left(comments, POLICY, permissions("1", pages, 7, "answers"))).at,
    );
    // By the next one no permission is known any more.
    nowMs += 130_000;
  }
  expect(seen).toEqual([["src/a.ts"], ["src/a.ts"], []]);
});
