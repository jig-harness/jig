// Scope: a severe finding that the reviewer reports only in its summary keeps
// a pull request from being ready and asks for a round, and a summary that the
// Hub cannot read never passes for a clean one.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { BASE, HEAD, REPO_ID } from "./hub-intake-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import { checked, pullOnHub, ROUND } from "./hub-rounds-fixture.ts";

const OLD_HEAD = "8".repeat(40);
const AT = "2026-12-16T12:00:00Z";
const REVIEWER = { __typename: "Bot", login: "reviewer", databaseId: 77 };

const HIGH = {
  fingerprint: "aaaa000011112222",
  path: "src/a.ts",
  line: 12,
  severity: "high",
  comment: "The lock is never released.",
  reason: "winddown-deferred",
};
const bullet = ({ path, line, severity, comment }: typeof HIGH) =>
  `- \`${path}:${line}\` — 🟠 **${severity}** · 🏷️ category: correctness — ${comment}`;
const encoded = (value: unknown) =>
  `<!-- ai-review-backlog: ${Buffer.from(JSON.stringify(value)).toString("base64")} -->`;

interface Summary {
  readonly backlog?: unknown;
  readonly lines?: readonly string[];
  readonly head?: string;
  readonly author?: object;
  readonly at?: string;
}
/** The one comment a reviewer edits in place. */
const summary = ({
  backlog,
  lines = ["_No findings._"],
  head = HEAD,
  author = REVIEWER,
  at = AT,
}: Summary = {}) => ({
  id: "IC_summary",
  body: [
    "<!-- ai-code-review -->",
    ...lines,
    `<!-- ai-reviewed-sha: ${head} -->`,
    ...(backlog === undefined ? [] : [encoded(backlog)]),
  ].join("\n"),
  author,
  createdAt: AT,
  updatedAt: at,
});
type Comment = ReturnType<typeof summary>;

const POLICY = "review:\n  reviewer_app: reviewer\n";
const base = (text: string) => ({
  target: {
    oid: BASE,
    file: {
      object: {
        __typename: "Blob",
        oid: "c".repeat(40),
        text,
        isTruncated: false,
      },
    },
  },
});
const reviewerCheck = (conclusion: string, slug: string) => ({
  __typename: "CheckRun",
  databaseId: 31,
  name: slug === "coderabbitai" ? "CodeRabbit" : "AI review",
  title: "2 findings — 0 blocker, 1 high",
  isRequired: false,
  startedAt: "2026-12-16T11:00:00Z",
  status: "COMPLETED",
  conclusion,
  checkSuite: { app: { slug } },
});

/** A pull request whose checks passed, with these comments on it. */
function reviewed(
  comments: readonly Comment[],
  more: Record<string, unknown> = {},
  policy = POLICY,
  slug = "reviewer",
) {
  const contexts =
    checked("SUCCESS").headRef.target.statusCheckRollup.contexts.nodes;
  return {
    mergeStateStatus: "CLEAN",
    witnessComments: list(comments.map(({ id: _id, ...shown }) => shown)),
    summaryComments: list(
      comments.map(({ id, createdAt, author }) => ({ id, createdAt, author })),
    ),
    headRef: {
      target: {
        oid: HEAD,
        statusCheckRollup: {
          contexts: list([...contexts, reviewerCheck("NEUTRAL", slug)]),
        },
      },
    },
    ...more,
    baseRef: base(policy),
  };
}

type OnHub = Awaited<ReturnType<typeof pullOnHub>>;
const judged = ({ hub }: OnHub) =>
  hub.hub.workItem(ROUND, [String(REPO_ID)])?.pullJudgment;
const isDue = (on: OnHub) => on.due().includes(ROUND);
const READY = { reasons: [] };
const threadBy = (
  {
    isResolved = false,
    commit = HEAD,
    line = 12,
    author = REVIEWER as object,
  } = {},
  id = "thread-1",
) => ({
  reviewThreads: {
    ...list([
      {
        id,
        isResolved,
        comments: {
          totalCount: 1,
          nodes: [
            {
              authorAssociation: "NONE",
              author: { __typename: "Bot" },
              reviewActor: author,
              path: "src/a.ts",
              line,
              originalLine: line,
              pullRequestReview: {
                state: "COMMENTED",
                commit: { oid: commit },
              },
            },
          ],
        },
      },
    ]),
    totalCount: 1,
  },
});

test("a high finding only in the summary is no ready pull request, and gets a round", async () => {
  await using on = await pullOnHub();
  await on.read({}, reviewed([summary({ backlog: [HIGH] })]));
  expect(judged(on)).toMatchObject({
    reasons: ["findings"],
    openFindings: ["high at src/a.ts:12"],
  });
  expect(isDue(on)).toBe(true);
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(
    on.hub.hub.runningRound(ROUND, on.enrollment.hostId)?.round,
  ).toMatchObject({
    task: "review.respond",
    points: [{ id: "IC_summary", revision: Date.parse(AT) }],
  });
});

test("a finding in the summary's own text counts like a held one", async () => {
  await using on = await pullOnHub();
  await on.read({}, reviewed([summary({ lines: [bullet(HIGH)] })]));
  expect(judged(on)?.reasons).toEqual(["findings"]);
  expect(isDue(on)).toBe(true);
});

test("a clean summary, and one with nothing severe, are ready", async () => {
  await using on = await pullOnHub();
  await on.read({}, reviewed([summary()]));
  expect(judged(on)).toMatchObject(READY);
  const mild = ["medium", "low"].map((severity, index) => ({
    ...HIGH,
    severity,
    fingerprint: `mild${index}`,
  }));
  await on.read(
    {},
    reviewed([
      summary({
        backlog: mild,
        lines: mild.map(bullet),
        at: "2026-12-16T12:01:00Z",
      }),
    ]),
  );
  expect(judged(on)).toMatchObject(READY);
  expect(isDue(on)).toBe(false);
});

test("a newer review of a newer head without the finding clears it", async () => {
  await using on = await pullOnHub();
  // The reviewer has not looked at this head: the old summary says nothing.
  await on.read({}, reviewed([summary({ backlog: [HIGH], head: OLD_HEAD })]));
  expect(judged(on)?.reasons).toEqual(["review"]);
  await on.read({}, reviewed([summary({ at: "2026-12-16T12:05:00Z" })]));
  expect(judged(on)).toMatchObject(READY);
});

test("a finding with a thread blocks by its thread alone, until that is resolved", async () => {
  await using on = await pullOnHub();
  const comments = [summary({ lines: [bullet(HIGH)] })];
  await on.read({}, reviewed(comments, threadBy()));
  expect(judged(on)?.reasons).toEqual(["threads"]);
  expect(await on.offer()).toMatchObject({ ok: true });
  assert(typeof (await on.claim()) === "object");
  expect(
    on.hub.hub.runningRound(ROUND, on.enrollment.hostId)?.round.points,
  ).toEqual([{ id: "thread-1", revision: 1 }]);
});

test("a resolved thread answers its own finding and no other", async () => {
  await using on = await pullOnHub();
  const comments = [summary({ lines: [bullet(HIGH)] })];
  const resolved = { isResolved: true };
  await on.read({}, reviewed(comments, threadBy(resolved)));
  expect(judged(on)).toMatchObject(READY);
  for (const other of [
    { ...resolved, line: 13 },
    { ...resolved, commit: OLD_HEAD },
    { ...resolved, author: { __typename: "User", login: "reviewer" } },
  ]) {
    await on.read({}, reviewed(comments, threadBy(other)));
    expect(judged(on)?.reasons).toEqual(["findings"]);
  }
  // One thread does not answer two findings at its line.
  await on.read(
    {},
    reviewed(
      [
        summary({
          lines: [bullet(HIGH), bullet({ ...HIGH, comment: "Other." })],
        }),
      ],
      threadBy(resolved),
    ),
  );
  expect(judged(on)?.reasons).toEqual(["findings"]);
  // Nor a new one and another that the reviewer holds at that line.
  const both = [
    summary({
      lines: [bullet(HIGH)],
      backlog: [{ ...HIGH, comment: "Other." }],
    }),
  ];
  for (const isResolved of [true, false]) {
    await on.read({}, reviewed(both, threadBy({ isResolved })));
    expect(judged(on)?.reasons).toContain("findings");
  }
  // Nobody can tell which of the two the thread was, even if one is mild.
  await on.read(
    {},
    reviewed(
      [
        summary({
          lines: [bullet(HIGH)],
          backlog: [{ ...HIGH, severity: "medium", comment: "Other." }],
        }),
      ],
      threadBy(resolved),
    ),
  );
  expect(judged(on)?.reasons).toEqual(["findings"]);
  // A held finding was never posted at a line, so no resolved thread is its own.
  await on.read(
    {},
    reviewed([summary({ backlog: [HIGH] })], threadBy(resolved)),
  );
  expect(judged(on)?.reasons).toEqual(["findings"]);
});

test("only the configured reviewer's own account reports findings", async () => {
  await using on = await pullOnHub();
  for (const author of [
    { __typename: "User", login: "reviewer" },
    { __typename: "Bot", login: "another" },
  ]) {
    await on.read(
      {},
      reviewed([
        summary({ at: "2026-12-16T11:00:00Z" }),
        { ...summary({ backlog: [HIGH], author }), id: "IC_other" },
      ]),
    );
    expect(judged(on)).toMatchObject(READY);
    // Nor does somebody else's clean summary hide the reviewer's.
    await on.read(
      {},
      reviewed([
        summary({ backlog: [HIGH], at: "2026-12-16T11:00:00Z" }),
        { ...summary({ author }), id: "IC_other" },
      ]),
    );
    expect(judged(on)?.reasons).toEqual(["findings"]);
  }
});

test.each([
  ["a marker that is no base64", ["<!-- ai-review-backlog: ??? -->"]],
  ["a marker without its end", ["<!-- ai-review-backlog: W10="]],
  ["two markers", [encoded([]), encoded([])]],
  ["a list that is none", [encoded({ findings: [] })]],
  ["an entry without a path", [encoded([{ ...HIGH, path: "" }])]],
  ["an unknown severity", [encoded([{ ...HIGH, severity: "grave" }])]],
  ["a missing severity", [encoded([{ ...HIGH, severity: undefined }])]],
  ["a finding whose line names none", ["- `src/a.ts:12` — The lock stays."]],
  [
    "more findings than it lists",
    ["> 2 finding(s) without a diff-anchorable line"],
  ],
  ["a severe finding in prose", ["**High**: the lock in src/a.ts stays."]],
  [
    "a severe finding in a table",
    ["| 🟠 high | src/a.ts:12 | The lock stays. |"],
  ],
  ["a severe finding in a numbered list", [bullet(HIGH).replace("- ", "1. ")]],
  [
    "the words of a finding again at another place in a numbered list",
    [bullet(HIGH), bullet({ ...HIGH, path: "src/b.ts" }).replace("- ", "1. ")],
  ],
  [
    "a finding that an unclosed comment hides",
    [
      bullet({ ...HIGH, severity: "low", comment: "It reads <!-- badly." }),
      bullet(HIGH),
    ],
  ],
  [
    "held findings without their record",
    [
      "<details><summary>🗂️ <b>Beyond this PR</b> — 1 finding(s) for triage (not posted inline)</summary>",
      "",
      bullet(HIGH),
      "</details>",
    ],
  ],
])("a summary with %s is unreadable, never ready", async (_, lines) => {
  await using on = await pullOnHub();
  await on.read({}, reviewed([summary({ lines })]));
  expect(judged(on)).toMatchObject({
    reasons: ["evidence"],
    unread: ["findings"],
  });
});

test("an example in a code block is no finding and breaks nothing", async () => {
  await using on = await pullOnHub();
  const lines = [
    "```md",
    bullet(HIGH),
    "<!-- ai-review-backlog: ??? -->",
    "```",
  ];
  await on.read({}, reviewed([summary({ lines })]));
  expect(judged(on)).toMatchObject(READY);
});

test("without the comment's ID the finding still blocks", async () => {
  await using on = await pullOnHub();
  await on.read(
    {},
    reviewed([summary({ backlog: [HIGH] })], { summaryComments: undefined }),
  );
  expect(judged(on)?.reasons).toEqual(["findings"]);
  expect(isDue(on)).toBe(false);
});

const REVIEWS = `${POLICY}  reviewer_evidence: review_object\n`;
const review = (
  id: string,
  body: string,
  commit = HEAD,
  author = REVIEWER,
) => ({
  id,
  state: "COMMENTED",
  body,
  commit: { oid: commit },
  author,
});
function reviews(...given: readonly ReturnType<typeof review>[]) {
  return {
    reviewBodies: list(given),
    timelineItems: list(
      given.map(({ body: _body, ...shown }, index) => ({
        ...shown,
        __typename: "PullRequestReview",
        fullDatabaseId: String(index + 1),
        submittedAt: AT,
      })),
    ),
  };
}

test("a review that only comments reports its findings in its body", async () => {
  await using on = await pullOnHub();
  const body = [bullet(HIGH), encoded([])].join("\n");
  // The reviewer's later reply is a review without a text.
  await on.read(
    {},
    reviewed([], reviews(review("PRR_1", body), review("PRR_2", "")), REVIEWS),
  );
  expect(judged(on)?.reasons).toEqual(["findings"]);
  expect(await on.offer()).toMatchObject({ ok: true });
  assert(typeof (await on.claim()) === "object");
  expect(
    on.hub.hub.runningRound(ROUND, on.enrollment.hostId)?.round.points,
  ).toEqual([{ id: "PRR_1", revision: 1 }]);
});

test("a review of an earlier head and an empty one report nothing", async () => {
  await using on = await pullOnHub();
  await on.read(
    {},
    reviewed(
      [],
      reviews(review("PRR_1", bullet(HIGH), OLD_HEAD), review("PRR_2", "")),
      REVIEWS,
    ),
  );
  expect(judged(on)).toMatchObject(READY);
});

test("a review whose text is missing or of no known format is unreadable", async () => {
  await using on = await pullOnHub();
  const unreadable = { reasons: ["evidence"], unread: ["findings"] };
  const known = reviews(review("PRR_1", ""));
  await on.read(
    {},
    reviewed([], { ...known, reviewBodies: list([]) }, REVIEWS),
  );
  expect(judged(on)).toMatchObject(unreadable);
  await on.read(
    {},
    reviewed([], reviews(review("PRR_1", "One severe problem.")), REVIEWS),
  );
  expect(judged(on)).toMatchObject(unreadable);
});

test("a reviewer with a format of its own is read in that format", async () => {
  await using on = await pullOnHub();
  const RABBIT = "review:\n  reviewer_app: coderabbitai\n";
  const author = { __typename: "Bot", login: "coderabbitai", databaseId: 78 };
  const said = (body: string) =>
    reviewed(
      [],
      reviews(review("PRR_1", body, HEAD, author as typeof REVIEWER)),
      RABBIT,
      "coderabbitai",
    );
  const outside = readFileSync(
    join(
      import.meta.dir,
      "../drive-pr/__tests__/fixtures/coderabbit/current-outside-diff.md",
    ),
    "utf8",
  );
  await on.read(
    {},
    said(
      outside
        .replaceAll(" Minor<", " Critical<")
        .replaceAll(" Minor**", " Critical**"),
    ),
  );
  const judgment = judged(on);
  expect(judgment?.reasons).toEqual(["findings"]);
  expect(judgment?.openFindings?.[0]).toMatch(/^blocker at .+:\d+$/);
  await on.read({}, said("**Actionable comments posted: 0**"));
  expect(judged(on)).toMatchObject(READY);
  // A layout that nobody knows, alone or beside the known line.
  for (const more of ["", "**Actionable comments posted: 0**\n\n"]) {
    await on.read(
      {},
      said(
        `${more}<details>\n<summary>Severe comments (1)</summary>\n\nIt breaks.\n</details>`,
      ),
    );
    expect(judged(on)).toMatchObject({ unread: ["findings"] });
  }
  // The section of confirmations is no finding, unless it holds a severe one.
  const confirmed = (words: string) =>
    said(
      `**Actionable comments posted: 0**\n\n<details>\n<summary>🔇 Additional comments (1)</summary>\n\n${words}\n</details>`,
    );
  await on.read({}, confirmed("`12-14`: The major version is right."));
  expect(judged(on)).toMatchObject(READY);
  const critical =
    "_🎯 Functional Correctness_ | _🔴 Critical_ | _⚡ Quick win_";
  await on.read({}, confirmed(`\`\`\`md\n${critical}\n\`\`\``));
  expect(judged(on)).toMatchObject(READY);
  await on.read({}, confirmed(critical));
  expect(judged(on)).toMatchObject({ unread: ["findings"] });
  // Another severe finding that is counted does not stand in for it.
  await on.read(
    {},
    said(
      `${outside
        .replaceAll(" Minor<", " Critical<")
        .replaceAll(
          " Minor**",
          " Critical**",
        )}\n\n<summary>🔇 Additional comments (1)</summary>\n\n${critical}\n`,
    ),
  );
  expect(judged(on)).toMatchObject({ unread: ["findings"] });
  await on.read({}, said("Something else entirely."));
  expect(judged(on)).toMatchObject({ unread: ["findings"] });
  // It counts a comment that is not there.
  await on.read(
    {},
    said(
      "<details>\n<summary>⚠️ Outside diff range comments (2)</summary><blockquote>\n\n</blockquote></details>",
    ),
  );
  expect(judged(on)).toMatchObject({
    reasons: ["evidence"],
    unread: ["findings"],
  });
});

test("a repository's own way to write a severity is read", async () => {
  await using on = await pullOnHub();
  const lines = ["- `src/a.ts:12` — **Severe** · The lock is never released."];
  const own = `${POLICY}  severity_formats:\n    - login: reviewer\n      shape: bold-token\n      severities:\n        Severe: high\n`;
  await on.read({}, reviewed([summary({ lines })]));
  expect(judged(on)).toMatchObject({ unread: ["findings"] });
  await on.read({}, reviewed([summary({ lines })], {}, own));
  expect(judged(on)?.reasons).toEqual(["findings"]);
});
