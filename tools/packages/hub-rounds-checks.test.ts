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
import { HEAD } from "./hub-intake-fixture.ts";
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
