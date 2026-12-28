// Scope: which failed checks of a pull request start a repair round, from the
// read of GitHub to the answer that the host publishes.
import { strict as assert } from "node:assert";
import { createPrivateKey } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  digestOf,
  type Proposal,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import { BASE, HEAD } from "./hub-intake-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import { BRANCH, publisherScratch } from "./publisher-fixture.ts";
import { openPull, published } from "./publisher-rounds-fixture.ts";
import { ROUND, checked, pullOnHub } from "./hub-rounds-fixture.ts";

/** How the same check ended on the tip of the base branch. */
const onBase = (conclusion: string | null, app = "github-actions") => ({
  baseChecksRef: {
    target: {
      statusCheckRollup: {
        contexts: list([
          {
            __typename: "CheckRun",
            name: "gates",
            startedAt: "2026-12-16T10:00:00Z",
            status: conclusion ? "COMPLETED" : "IN_PROGRESS",
            conclusion,
            checkSuite: { app: { slug: app } },
          },
        ]),
      },
    },
  },
});

/** The required commit status of the head, as it was last set. */
const statusAt = (createdAt: string, state = "FAILURE") => ({
  headRef: {
    target: {
      oid: HEAD,
      statusCheckRollup: {
        contexts: list([
          {
            __typename: "StatusContext",
            context: "gates",
            isRequired: true,
            state,
            createdAt,
          },
        ]),
      },
    },
  },
});

test("a check that also fails on the base starts a round once the base is green, without a delivery", async () => {
  await using on = await pullOnHub();
  const failed = checked("FAILURE");
  await on.read({}, { ...failed, ...onBase("FAILURE") });
  expect(on.due()).toEqual([]);
  await on.read({}, { ...failed, ...onBase("SUCCESS") });
  expect(on.due()).toEqual([ROUND]);
  // Neither another app's check of that name nor an unfinished or cancelled
  // run says that the base fails.
  for (const base of [
    onBase("FAILURE", "sample-app"),
    onBase(null),
    onBase("CANCELLED"),
  ]) {
    await on.read({}, { ...failed, ...onBase("FAILURE") });
    expect(on.due()).toEqual([]);
    await on.read({}, { ...failed, ...base });
    expect(on.due()).toEqual([ROUND]);
  }
});

/** The head's required check and its reviewer's check, null while they run. A
 * reviewer that is done left a summary of `reviewed`. */
const withReviewer = (
  gates: string | null,
  reviewer: string | null,
  reviewed: string | null = reviewer && HEAD,
) => ({
  witnessComments: list(
    reviewed
      ? [
          {
            databaseId: 21,
            author: { __typename: "Bot", login: "a-reviewer" },
            body: `<!-- ai-code-review -->\n### 1 finding\n<!-- ai-reviewed-sha:${reviewed} -->`,
            createdAt: "2026-12-16T11:02:00Z",
            updatedAt: "2026-12-16T11:02:00Z",
          },
        ]
      : [],
  ),
  baseRef: {
    target: {
      oid: BASE,
      file: {
        object: {
          __typename: "Blob",
          oid: "8".repeat(40),
          isTruncated: false,
          text: 'review: {reviewer_app: a-reviewer, reviewer_check_pattern: "^Review$"}',
        },
      },
    },
  },
  headRef: {
    target: {
      oid: HEAD,
      statusCheckRollup: {
        contexts: list(
          [
            { databaseId: 12, name: "gates", app: "github-actions", gates },
            { databaseId: 13, name: "Review", app: "a-reviewer", reviewer },
          ].map(({ databaseId, name, app, ...ended }) => {
            const conclusion = ended.gates ?? ended.reviewer ?? null;
            return {
              __typename: "CheckRun",
              databaseId,
              name,
              isRequired: name === "gates",
              startedAt: "2026-12-16T11:00:00Z",
              status: conclusion ? "COMPLETED" : "IN_PROGRESS",
              conclusion,
              checkSuite: { app: { slug: app } },
            };
          }),
        ),
      },
    },
  },
});

test("a finished review starts its round while the checks run, and takes along one that fails before the claim", async () => {
  await using on = await pullOnHub();
  const findings = { "thread-1": ["app"] } as const;
  await on.read(findings, withReviewer(null, null));
  expect(on.due()).toEqual([]);
  await on.read({}, withReviewer(null, "SUCCESS"));
  expect(on.due()).toEqual([]);
  // Its check ended, but its summary is still that of an earlier commit.
  await on.read(findings, withReviewer(null, "SUCCESS", "c".repeat(40)));
  expect(on.due()).toEqual([]);
  await on.read(findings, withReviewer(null, "SUCCESS"));
  expect(on.due()).toEqual([ROUND]);
  expect(await on.offer()).toMatchObject({ ok: true });

  await on.read(findings, withReviewer("FAILURE", "SUCCESS"));
  expect(await on.claim()).toBe("stale-evidence");
  expect(on.due()).toEqual([ROUND]);
  expect(await on.offer()).toMatchObject({ ok: true });
  expect(await on.claim()).toMatchObject({ attempt: 1 });
  expect(
    on.hub.hub.runningRound(ROUND, on.enrollment.hostId)?.round,
  ).toMatchObject({
    task: "review.respond",
    points: [{ id: "thread-1" }],
    checks: [{ id: "12", name: "gates" }],
  });
});

test("a check that passes meanwhile leaves the offered round as it is", async () => {
  await using on = await pullOnHub();
  const findings = { "thread-1": ["app"] } as const;
  await on.read(findings, withReviewer(null, "SUCCESS"));
  expect(await on.offer()).toMatchObject({ ok: true });
  await on.read(findings, withReviewer("SUCCESS", "SUCCESS"));
  expect(await on.claim()).toMatchObject({ attempt: 1 });
});

test("a round that finds its check unrelated reaches the Hub without a push, and a failed retry starts another", async () => {
  await using on = await pullOnHub();
  const failedAt = (time: string) => statusAt(`2026-12-16T${time}Z`);
  await on.read({}, failedAt("11:00:00"));
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));

  await on.host.status();
  const enrollment = on.host.state.read();
  assert(enrollment);
  const report = hubResults(
    createHubClient(on.hub.pin, on.scratch.clock),
    () => ({
      ...enrollment,
      key: createPrivateKey(enrollment.privateKey),
    }),
  );
  await using publisher = publisherScratch();
  const { baseSha, headSha } = openPull(publisher, undefined);
  const { workId, attempt, leaseId, evidenceRevision } = lease;
  const why = "The status fails for every pull request.";
  writeFileSync(join(publisher.files, "why.txt"), why);
  const proposal: Proposal = {
    workId,
    attempt,
    evidenceRevision,
    expectedHeadSha: HEAD,
    localChecksPassed: false,
    unrelatedChecks: ["gates"],
    artifacts: [
      {
        artifactId: "why",
        kind: "log-summary",
        relativePath: "why.txt",
        digest: digestOf(why),
        sizeBytes: Buffer.byteLength(why),
      },
    ],
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      tokenBreakdown: [
        {
          provider: "openai",
          model: "real-model",
          inputTokens: 1,
          outputTokens: 1,
          startedAtMs: 1_000,
          endedAtMs: 2_000,
        },
      ],
    },
    summary: "The failed check is outside the change.",
  };
  const claim = {
    workId,
    attempt,
    leaseId,
    evidenceRevision,
    baseSha: headSha,
    round: { prNumber: 41, branch: BRANCH, comparisonBaseSha: baseSha },
  };
  expect(
    await publisher
      .start({ report })
      .publish(publisher.request(proposal, claim)),
  ).toEqual(published);
  expect(publisher.remote.show("rev-parse", BRANCH)).toBe(headSha);

  await on.read({}, failedAt("11:00:00"));
  expect(on.due()).toEqual([]);
  await on.read({}, statusAt("2026-12-16T11:05:00Z", "PENDING"));
  expect(on.due()).toEqual([]);
  await on.read({}, failedAt("11:10:00"));
  expect(on.due()).toEqual([ROUND]);
});
