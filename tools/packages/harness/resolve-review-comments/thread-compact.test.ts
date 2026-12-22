import { scriptArgv } from "../skill-argv.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { spawnSync } from "../../../../plugin/shared/guarded-git-spawn.ts";
import {
  stripBotBoilerplate,
  summarizeResolvedThread,
} from "../../../../packages/harness/src/shared/review-threads/thread-compact.ts";

describe("stripBotBoilerplate", () => {
  test("strips collapsible bot walkthrough and duplicated AI-agent prompt blocks", () => {
    const body = [
      "_⚠️ Potential issue_ | _🟠 Major_",
      "",
      "**Null dereference when config is absent.**",
      "",
      "Guard `cfg.path` before calling `resolve()`.",
      "",
      "<details>",
      "<summary>🤖 Prompt for AI Agents</summary>",
      "",
      "In `src/app.ts` around line 42, guard `cfg.path` before calling `resolve()`...",
      "</details>",
      "",
      "<details>",
      "<summary>🧩 Analysis chain</summary>",
      "🏁 Scripts executed: rg cfg.path",
      "</details>",
      "",
      "<details>",
      "<summary>📝 Committable suggestion</summary>",
      "",
      "```suggestion",
      "if (cfg.path) resolve(cfg.path);",
      "```",
      "</details>",
    ].join("\n");

    const cleaned = stripBotBoilerplate(body, true);
    expect(cleaned).toContain("**Null dereference when config is absent.**");
    expect(cleaned).toContain("Committable suggestion");
    expect(cleaned).toContain("```suggestion");
    expect(cleaned).not.toContain("Prompt for AI Agents");
    expect(cleaned).not.toContain("Analysis chain");
    expect(cleaned.length).toBeLessThan(body.length);
  });

  test("leaves a literal details example in a fence alone and still strips the bot block after it", () => {
    const body = [
      "**Finding.**",
      "",
      "```markdown",
      "<details><summary>Example</summary>",
      "kept example",
      "</details>",
      "```",
      "",
      "<details>",
      "<summary>🤖 Prompt for AI Agents</summary>",
      "duplicated prompt",
      "</details>",
    ].join("\n");
    const cleaned = stripBotBoilerplate(body, true);
    expect(cleaned).toContain("<details><summary>Example</summary>");
    expect(cleaned).toContain("kept example");
    expect(cleaned).not.toContain("duplicated prompt");
  });

  test("keeps a substantive heading that only contains a walkthrough word", () => {
    const body = [
      "**Finding.**",
      "<details><summary>Failure walkthrough</summary>the failure evidence</details>",
      "<details><summary>Finishing touches required</summary>still to do</details>",
      "<details><summary>🧩 Analysis chain</summary>**high** only failure evidence</details>",
    ].join("\n");
    const cleaned = stripBotBoilerplate(body, true);
    expect(cleaned).toContain("Failure walkthrough");
    expect(cleaned).toContain("the failure evidence");
    expect(cleaned).toContain("Finishing touches required");
    expect(cleaned).toContain("**high** only failure evidence");
  });

  test("collapses blank lines only where a block was removed", () => {
    const body = [
      "**Finding.**",
      "",
      "<details><summary>Walkthrough</summary>boilerplate</details>",
      "",
      "```suggestion",
      "one",
      "",
      "",
      "two",
      "```",
    ].join("\n");
    const cleaned = stripBotBoilerplate(body, true);
    expect(cleaned).not.toContain("boilerplate");
    // The suggestion's own blank run is the reviewer's text, not ours.
    expect(cleaned).toContain("one\n\n\ntwo");
  });

  test("keeps a matching block that is the only place its finding is stated", () => {
    const only =
      "<details><summary>Walkthrough</summary>The migration deletes existing rows.</details>";
    expect(stripBotBoilerplate(only, true)).toBe(only);
    // A hidden marker outside the block is not content: the finding is still
    // the block's own, so the comment stays.
    const marked = `<!-- ai-review-inline -->\n${only}`;
    expect(stripBotBoilerplate(marked, true)).toBe(marked);
  });

  test("preserves human comments verbatim and keeps hidden HTML markers", () => {
    const humanBody =
      "Please keep this.\n<details><summary>🤖 Prompt for AI Agents</summary>verbatim</details>";
    expect(stripBotBoilerplate(humanBody, false)).toBe(humanBody);

    const withMarker =
      "Finding text\n<details><summary>📝 Walkthrough</summary>verbose\n<!-- jig:keep-me -->\n</details>";
    const cleaned = stripBotBoilerplate(withMarker, true);
    expect(cleaned).toContain("Finding text");
    expect(cleaned).toContain("<!-- jig:keep-me -->");
    expect(cleaned).not.toContain("verbose");
  });
});

describe("summarizeResolvedThread", () => {
  test("emits compact index with outcome, markers, trust, and redaction", () => {
    const longBotBody =
      "**Missing check on line 10**\n\n" +
      "Long explanation ".repeat(80) +
      "\n<details><summary>🤖 Prompt for AI Agents</summary>dup</details>";
    const replyBody =
      "**deferred** — tracked in #4099 for #discussion_r987654\n<!-- drive-pr-deferred: #4099 -->";

    const summary = summarizeResolvedThread({
      threadId: null,
      redacted: true,
      confirmedHumanStarted: false,
      startedByBot: true,
      path: "src/foo.ts",
      line: 10,
      startLine: null,
      diffSide: "RIGHT",
      startDiffSide: null,
      isOutdated: false,
      url: null,
      commentsTruncated: false,
      comments: [
        {
          author: { login: "coderabbitai[bot]", __typename: "Bot" },
          authorAssociation: "NONE",
          authorRepositoryWriter: false,
          body: longBotBody,
        },
        {
          author: { login: "alice", __typename: "User" },
          authorAssociation: "MEMBER",
          authorRepositoryWriter: true,
          body: replyBody,
        },
      ],
      redactBody: (b) =>
        b == null
          ? null
          : b.replace(/#discussion_r\d+/g, "#discussion_r[redacted]"),
    });

    expect(summary.resolvedSummary).toBe(true);
    expect(summary.isResolved).toBe(true);
    expect(summary.outcome).toBe("deferred");
    expect(summary.outcomeAuthor).toBe("alice");
    expect(summary.outcomeAuthorRepositoryWriter).toBe(true);
    expect(summary.humanParticipated).toBe(true);
    expect(summary.commentCount).toBe(2);
    expect(summary.markers).toEqual(["<!-- drive-pr-deferred: #4099 -->"]);
    expect(summary.lastReplySummary).toContain("#4099");
    expect(summary.lastReplySummary).not.toContain("#discussion_r987654");
    expect(summary.outcomeSummary).toContain("#4099");
    expect(summary.trustedOutcome).toBe("deferred");
    expect(summary.comments).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(summary), "utf8")).toBeLessThan(
      Buffer.byteLength(longBotBody, "utf8"),
    );
  });
});

describe("summarizeResolvedThread outcomes", () => {
  const base = {
    threadId: "PRRT_x",
    redacted: true,
    confirmedHumanStarted: false,
    startedByBot: true,
    path: "src/foo.ts",
    line: 1,
    startLine: null,
    diffSide: "RIGHT",
    startDiffSide: null,
    isOutdated: false,
    url: null,
    commentsTruncated: false,
    codeScanning: { number: 7, state: "open", tool: "SonarCloud" },
    redactBody: (b: string | null | undefined) => b ?? null,
  };

  test("keeps the last trusted outcome separately from an unverified later reply", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        {
          author: { login: "bot[bot]", __typename: "Bot" },
          body: "**Bug.**",
        },
        {
          author: { login: "alice", __typename: "User" },
          authorRepositoryWriter: true,
          body: "**accepted** — fixed in this round.\n<!-- drive-pr-accepted: abc -->",
        },
        {
          author: { login: "dave", __typename: "User" },
          authorRepositoryWriter: null,
          body: "**moot** — looks gone.\n<!-- drive-pr-moot: def -->",
        },
      ],
    });
    expect(summary.outcome).toBe("moot");
    expect(summary.outcomeAuthorRepositoryWriter).toBeNull();
    expect(summary.trustedOutcome).toBe("accepted");
    expect(summary.trustedOutcomeAuthor).toBe("alice");
    expect(summary.markers).toEqual(["<!-- drive-pr-accepted: abc -->"]);
    expect(summary.outcomeSummary).toContain("accepted");
    // The later reply's author permission could not be read, so the trusted
    // outcome is not the thread's current decision on its own.
    expect(summary.outcomeUnverified).toBe(true);
    expect(summary.codeScanning).toEqual({
      number: 7,
      state: "open",
      tool: "SonarCloud",
    });
  });

  test("accepts the outcome grammar the posting script accepts", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        {
          author: { login: "alice", __typename: "User" },
          authorRepositoryWriter: true,
          body: "**deferred** filed ENG-11",
        },
      ],
    });
    expect(summary.outcome).toBe("deferred");
    expect(summary.trustedOutcome).toBe("deferred");
    expect(summary.outcomeSummary).toContain("ENG-11");
  });

  test("previews the line a deferral was filed on, not just the first", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        {
          author: { login: "alice", __typename: "User" },
          authorRepositoryWriter: true,
          body: "**deferred** — depends on ENG-10.\nFiled ENG-11 for this finding.",
        },
      ],
    });
    expect(summary.outcomeSummary).toContain("ENG-11");
  });

  test("still reports no outcome for a bare token", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        {
          author: { login: "alice", __typename: "User" },
          authorRepositoryWriter: true,
          body: "**accepted**",
        },
      ],
    });
    expect(summary.outcome).toBeNull();
    expect(summary.outcomeSummary).toBeNull();
  });

  test("advertises a marker too long to keep instead of dropping it silently", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        {
          author: { login: "alice", __typename: "User" },
          authorRepositoryWriter: true,
          body: `**deferred** — filed.\n<!-- ${"x".repeat(220)} -->`,
        },
      ],
    });
    expect(summary.markersTruncated).toBe(true);
    expect(summary.markers).toEqual([]);
  });
});

describe("summarizeResolvedThread full-read reasons", () => {
  const base = {
    threadId: "PRRT_y",
    redacted: false,
    confirmedHumanStarted: false,
    startedByBot: true,
    path: "src/foo.ts",
    line: 1,
    startLine: null,
    diffSide: "RIGHT",
    startDiffSide: null,
    isOutdated: false,
    url: null,
    commentsTruncated: false,
    redactBody: (b: string | null | undefined) => b ?? null,
  };
  const bot = { login: "bot[bot]", __typename: "Bot" };
  const alice = { login: "alice", __typename: "User" };

  test("a bot finding with one verified decision reply is conclusive", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        { author: bot, body: "**Bug.**\nDetails on a second line." },
        {
          author: alice,
          authorRepositoryWriter: true,
          body: "**deferred** filed ENG-11\n<!-- drive-pr-deferred: ENG-11 -->",
        },
      ],
    });
    expect(summary.fullReadRequired).toBeUndefined();
    expect(summary.fullReadReasons).toBeUndefined();
  });

  test("an unreadable reply between a verified decision and a non-writer's reply leaves it unverified", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        { author: bot, body: "**Bug.**" },
        {
          author: alice,
          authorRepositoryWriter: true,
          body: "**accepted** — fixed.",
        },
        {
          author: { login: "carol", __typename: "User" },
          authorRepositoryWriter: null,
          body: "**rejected** — not a bug.",
        },
        {
          author: { login: "dave", __typename: "User" },
          authorRepositoryWriter: false,
          body: "**moot** — gone.",
        },
      ],
    });
    expect(summary.outcomeAuthorRepositoryWriter).toBe(false);
    expect(summary.outcomeUnverified).toBe(true);
    expect(summary.fullReadReasons).toContain("later-unverified-outcome");
  });

  test("a later unverified reply with the same outcome token still supersedes", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        { author: bot, body: "**Bug.**" },
        {
          author: alice,
          authorRepositoryWriter: true,
          body: "**deferred** filed ENG-11",
        },
        {
          author: { login: "carol", __typename: "User" },
          authorRepositoryWriter: null,
          body: "**deferred** filed ENG-12 instead",
        },
      ],
    });
    expect(summary.outcomeSummary).toContain("ENG-11");
    expect(summary.outcomeUnverified).toBe(true);
    expect(summary.fullReadRequired).toBe(true);
  });

  test("a person's middle reply the previews do not show requires the full thread", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        { author: bot, body: "**Bug.**" },
        {
          author: alice,
          authorRepositoryWriter: true,
          body: "Do not make this fix.",
        },
        {
          author: alice,
          authorRepositoryWriter: true,
          body: "**accepted** — fixed.",
        },
      ],
    });
    expect(summary.fullReadReasons).toEqual(["person-reply-not-shown"]);
  });

  test("an outcome preview cut inside a key requires the full thread", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        { author: bot, body: "**Bug.**" },
        {
          author: alice,
          authorRepositoryWriter: true,
          body: `**deferred** — ${"x".repeat(180)} filed ENG-12345`,
        },
      ],
    });
    expect(summary.outcomeSummary).toEndWith("…");
    expect(summary.fullReadReasons).toContain("outcome-preview-cut");
  });

  test("a truncated comment page requires the full thread whatever the previews show", () => {
    const summary = summarizeResolvedThread({
      ...base,
      commentsTruncated: true,
      comments: [
        { author: bot, body: "**Bug.**" },
        {
          author: alice,
          authorRepositoryWriter: true,
          body: "**accepted** — fixed.",
        },
      ],
    });
    expect(summary.fullReadRequired).toBe(true);
    expect(summary.fullReadReasons).toEqual(["comments-truncated"]);
  });

  test("a decision no verified writer posted requires the full thread", () => {
    const summary = summarizeResolvedThread({
      ...base,
      comments: [
        { author: bot, body: "**Bug.**" },
        { author: alice, body: "**accepted** — fixed." },
      ],
    });
    expect(summary.fullReadReasons).toEqual(["outcome-unverified-author"]);
  });
});

describe("list-unresolved-threads.ts CLI --resolved-summary & boilerplate stripping", () => {
  test("strips bot boilerplate by default, preserves full with --raw-bodies, and summarizes resolved threads under --resolved-summary", () => {
    const scratch = mkdtempSync(join(tmpdir(), "jig-list-threads-compact-"));
    try {
      const graphql = [
        {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "PRRT_open",
                      isResolved: false,
                      isOutdated: false,
                      path: "src/open.ts",
                      line: 12,
                      startLine: null,
                      diffSide: "RIGHT",
                      startDiffSide: null,
                      comments: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          {
                            url: "https://example.test/open#discussion_r1",
                            author: { login: "bot[bot]", __typename: "Bot" },
                            authorAssociation: "NONE",
                            body: "**Bug here.**\n<details><summary>🤖 Prompt for AI Agents</summary>\nDuplicate prompt text\n</details>",
                          },
                        ],
                      },
                    },
                    {
                      id: "PRRT_closed",
                      isResolved: true,
                      isOutdated: false,
                      path: "src/closed.ts",
                      line: 44,
                      startLine: null,
                      diffSide: "RIGHT",
                      startDiffSide: null,
                      comments: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          {
                            url: "https://example.test/closed#discussion_r2",
                            author: { login: "bot[bot]", __typename: "Bot" },
                            authorAssociation: "NONE",
                            body:
                              "**Old finding.**\n" +
                              "Detailed prose ".repeat(100),
                          },
                          {
                            url: "https://example.test/closed#discussion_r3",
                            author: { login: "alice", __typename: "User" },
                            authorAssociation: "MEMBER",
                            body: "**deferred** — tracked in #3099\n<!-- drive-pr-deferred: #3099 -->",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      ];
      writeFakeProgram(
        join(scratch, "gh"),
        `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "repo" && args[1] === "view") {
  console.log("owner repo");
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  console.log(${JSON.stringify(JSON.stringify(graphql))});
  process.exit(0);
}
process.exit(1);
`,
      );
      const script = scriptArgv(
        "resolve-review-comments",
        "list-unresolved-threads",
      );
      const env = {
        ...process.env,
        PATH: [scratch, process.env.PATH ?? ""].join(delimiter),
      };
      const run = (extra: string[]) => {
        const res = spawnSync(
          process.execPath,
          [...script, "42", "--no-alerts", ...extra],
          {
            env,
            timeout: 15_000,
          },
        );
        return { ...res, exitCode: res.status };
      };

      const dflt = run([]);
      expectSpawnExit(dflt, 0);
      const openLines = dflt.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(openLines).toHaveLength(1);
      expect(openLines[0].comments[0].body).toBe("**Bug here.**");

      const raw = run(["--raw-bodies"]);
      expectSpawnExit(raw, 0);
      const rawOpen = JSON.parse(raw.stdout.trim());
      expect(rawOpen.comments[0].body).toContain("Prompt for AI Agents");

      const summary = run(["--resolved-summary"]);
      expectSpawnExit(summary, 0);
      const summaryLines = summary.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(summaryLines).toHaveLength(2);
      expect(summaryLines[0].isResolved).toBe(false);
      expect(summaryLines[0].comments).toHaveLength(1);
      expect(summaryLines[1].isResolved).toBe(true);
      expect(summaryLines[1].resolvedSummary).toBe(true);
      expect(summaryLines[1].outcome).toBe("deferred");
      expect(summaryLines[1].markers).toEqual([
        "<!-- drive-pr-deferred: #3099 -->",
      ]);
      expect(summaryLines[1].comments).toBeUndefined();

      const fullResolved = run(["--include-resolved"]);
      expectSpawnExit(fullResolved, 0);
      expect(Buffer.byteLength(summary.stdout, "utf8")).toBeLessThan(
        Buffer.byteLength(fullResolved.stdout, "utf8"),
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
