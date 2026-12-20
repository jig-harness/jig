// Every fact that the matrix says the Hub stores, written through the operation
// that produces it and read back under a person's grant. The list comes from
// the matrix itself, so a new stored fact without a case here fails.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import type { MeasuredRow } from "../../packages/hub/src/storage/index.ts";
import type { ScopeRevision } from "../../packages/protocol/src/contract/entry.ts";
import {
  ALPHA,
  BETA,
  claimOf,
  confirmedOf,
  DAY,
  digest,
  DOLLAR,
  figures,
  HOUR,
  lineOf,
  type MeasuredHub,
  NOON,
  type Reader,
  rowOf,
  rows,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  type Fixture,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { approvedBy, sha } from "./hub-storage-read-fixture.ts";

/** The facts whose decision column begins with "Stored", in matrix order. */
function storedFacts(): readonly string[] {
  const matrix = readFileSync(
    new URL("../../design/hub-storage/fact-matrix.md", import.meta.url),
    "utf8",
  );
  return matrix
    .split("\n")
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .filter((cells) => cells.length === 10 && cells[8]?.startsWith("**Stored"))
    .map((cells) => cells[1] ?? "");
}

const EARLIER = NOON - 2 * HOUR;
const source = JSON.stringify(["host", runner.hostId]);
const event = (...parts: (string | number)[]) => JSON.stringify(parts);

let fixture: Fixture;
let m: MeasuredHub;
let reader: Reader;
let work: readonly MeasuredRow[];
let pull: readonly MeasuredRow[];
let issue: readonly MeasuredRow[];

const scope: ScopeRevision = {
  eventId: "scope",
  revision: 2,
  occurredAtMs: EARLIER,
  eventKind: "scope",
  criteriaDigest: digest("c"),
  requiredPulls: [{ forgeId: "forge", repo: "owner/repository", prNumber: 7 }],
  actor: "planner",
};

async function recordSources() {
  await m.readIssue(ALPHA, {
    state: "Done",
    closedAtMs: NOON,
    deliveryHistory: {
      coverage: "complete",
      events: [
        {
          eventId: "entry",
          revision: 1,
          occurredAtMs: EARLIER,
          eventKind: "workflow",
          state: "Todo",
        },
        scope,
      ],
    },
  });
  const approval = approvedBy(["one"]);
  await m.readPull(ALPHA, {
    state: "merged",
    additions: 12,
    deletions: 3,
    changedFiles: 2,
    landed: {
      eventId: "landed",
      revision: 3,
      occurredAtMs: EARLIER + HOUR,
      beforeSha: sha("b"),
      afterSha: sha("e"),
    },
    approvalEvidence: {
      ...approval,
      requirementsDigest: digest("f"),
      decisionChangedAtMs: EARLIER,
      events: [
        ...approval.events,
        {
          eventId: "asked",
          revision: 4,
          occurredAtMs: EARLIER,
          reviewerId: "user-one",
          reviewerKind: "human",
          actorId: "user-two",
          actorKind: "human",
          requestId: "request",
          action: "requested",
          requestedHeadSha: sha("a"),
        },
      ],
    },
  });
  await m.readChecks(ALPHA, { test: "passed" });
}

async function recordReport() {
  await m.report(ALPHA, {
    completedAtMs: EARLIER,
    runEvidence: runOf("child", {
      parentRunId: "parent",
      stage: "review",
      charges: [claimOf("one", { occurredAtMs: EARLIER - HOUR, revision: 5 })],
      verification: [
        {
          checkId: "test",
          definitionDigest: digest("1"),
          baseSha: sha("b"),
          headSha: sha("a"),
          treeDigest: digest("2"),
          policyDigest: digest("3"),
          attempt: 2,
          revision: 6,
          outcome: "passed",
          artifactDigest: digest("4"),
          observedAtMs: EARLIER - HOUR,
        },
      ],
    }),
    executionMeta: {
      procedure: "implement",
      model: "model-a",
      effort: "high",
      exitCode: 0,
      durationMs: 60_000,
      appliedContextBundles: [
        {
          bundleId: "rules",
          repoId: "owner/repository",
          commitSha: sha("d"),
          digest: digest("5"),
        },
      ],
    },
    usage: usageOf(lineOf({ startedAtMs: EARLIER - HOUR, endedAtMs: EARLIER })),
    learningSignals: [
      {
        signalId: "signal",
        category: "gate",
        targetRef: "packages/hub",
        summaryDigest: digest("6"),
        artifactId: "report-1",
      },
    ],
    actorAttribution: {
      sourceSystem: "github",
      externalActorId: "account-1",
      principalId: "claimed-principal",
    },
    summary: "Free text that no measurement keeps",
  });
  expect(
    await m.hub.confirmCharge(
      confirmedOf(
        ALPHA,
        claimOf("one", { occurredAtMs: EARLIER - HOUR, revision: 5 }),
      ),
    ),
  ).toEqual(accepted);
}

async function recordReview() {
  expect(
    await m.hub.recordReviewPage({
      sourceInstanceId: "forge",
      repositoryId: "repository",
      prNumber: 7,
      observedAtMs: NOON,
      reviewPage: { inventoryDigest: digest("7"), offset: 0, total: 2 },
      summaryFindings: [
        {
          sourceKind: "review-body",
          sourceId: "review-1",
          sourceRevision: 7,
          findingId: "finding-1",
          authorId: "user-one",
          body: "A finding in prose",
        },
      ],
      threads: [
        {
          threadId: "thread-1",
          threadRevision: 8,
          path: "src/a.ts",
          line: 3,
          resolved: false,
          comments: [
            { author: "user-one", createdAtMs: EARLIER, body: "A comment" },
          ],
        },
      ],
    }),
  ).toEqual(accepted);
  expect(
    await m.hub.recordReviewResponse({
      hostId: runner.hostId,
      workId: ALPHA.workId,
      attempt: 1,
      leaseId: ALPHA.leaseId,
      evidenceRevision: 9,
      receivedAtMs: NOON,
      threadOutcomes: [
        { threadId: "thread-1", threadRevision: 8, disposition: "fixed" },
      ],
      summaryOutcomes: [
        {
          sourceKind: "review-body",
          sourceId: "review-1",
          sourceRevision: 7,
          findingId: "finding-1",
          disposition: "deferred",
        },
      ],
    }),
  ).toEqual(accepted);
}

beforeAll(async () => {
  fixture = recoveryFixture();
  m = await startedHub(fixture);
  await recordSources();
  await recordReport();
  await recordReview();
  reader = await m.grantReader(["owner/repository"]);
  work = rows(m, reader);
  pull = rows(m, reader, ALPHA.pull.partition);
  issue = rows(m, reader, ALPHA.issue.partition);
});

afterAll(() => {
  m.hub[Symbol.dispose]();
  fixture[Symbol.dispose]();
});

const eventIs = (id: string) => (row: MeasuredRow) =>
  (row.details.event as { eventId?: string } | undefined)?.eventId === id;

function itemOf({ partition, target }: typeof ALPHA.pull) {
  const item = m.hub.sourceItem(partition, target);
  assert(item, "expected the item");
  return item;
}

/** A read gets the time it was made as its revision, or the next free one. Both
 * items were read twice at the same time. */
const SECOND_READ = NOON + 1;

const pullReport = (details: MeasuredRow["details"]) =>
  expect(rowOf(pull, "report")).toMatchObject({
    eventId: 'trusted:["pull",7]',
    revision: SECOND_READ,
    occurredAtMs: null,
    observedAtMs: NOON,
    coverage: "complete",
    details,
  });

const run = {
  source,
  eventId: event("result", "alpha", 1, "terminal"),
  revision: 1,
  occurredAtMs: EARLIER,
  observedAtMs: NOON,
  coverage: "complete",
  workId: "alpha",
  attempt: 1,
  hostId: runner.hostId,
  runId: "child",
};

const claim = {
  eventId: event("charge", "engine", "bill", "one", "alpha", 1, "child"),
  revision: 5,
  occurredAtMs: EARLIER - HOUR,
  observedAtMs: EARLIER,
  coverage: "complete",
  details: { stage: "review", charge: { amountMicros: DOLLAR } },
};

const receipt = {
  source,
  eventId: event("check", "alpha", 1, "child", "test", 2),
  revision: 6,
  occurredAtMs: null,
  observedAtMs: EARLIER - HOUR,
  coverage: "complete",
};

const landed = {
  source: "forge-landed",
  eventId: event('["pull",7]', "landed"),
  revision: 3,
  occurredAtMs: EARLIER + HOUR,
  observedAtMs: NOON,
  coverage: "complete",
  details: { landed: { beforeSha: sha("b"), afterSha: sha("e") } },
};

const scoped = {
  source: "tracker-history",
  eventId: event(ALPHA.issue.target, "scope"),
  revision: 2,
  occurredAtMs: EARLIER,
  observedAtMs: NOON,
  coverage: "complete",
  details: { event: scope },
};

const CASES: Readonly<Record<string, () => void>> = {
  "Workflow transition, including first entry": () =>
    expect(rowOf(issue, "delivery", eventIs("entry"))).toMatchObject({
      source: "tracker-history",
      eventId: event(ALPHA.issue.target, "entry"),
      revision: 1,
      occurredAtMs: EARLIER,
      observedAtMs: NOON,
      coverage: "complete",
      details: { event: { state: "Todo" } },
    }),
  "Scope commitment and required pulls": () =>
    expect(rowOf(issue, "delivery", eventIs("scope"))).toMatchObject(scoped),
  "Latest tracker state": () => {
    expect(rowOf(issue, "report")).toMatchObject({
      eventId: `trusted:${ALPHA.issue.target}`,
      revision: SECOND_READ,
      occurredAtMs: null,
      observedAtMs: NOON,
      coverage: "complete",
      details: { observation: { state: "Done", closedAtMs: NOON } },
    });
    expect(itemOf(ALPHA.issue)).toMatchObject({
      state: "Done",
      closedAtMs: NOON,
    });
  },
  "Merge event and landed range": () =>
    expect(rowOf(pull, "merge")).toMatchObject(landed),
  "Proposal head and base": () => {
    const proposal = { headSha: sha("a"), baseSha: sha("b") };
    pullReport({ observation: proposal });
    expect(itemOf(ALPHA.pull)).toMatchObject(proposal);
  },
  "Change size totals": () => {
    const size = { additions: 12, deletions: 3, changedFiles: 2 };
    pullReport({ observation: size });
    expect(itemOf(ALPHA.pull)).toMatchObject(size);
  },
  "Run evidence": () =>
    expect(rowOf(work, "run")).toMatchObject({
      ...run,
      parentRunId: "parent",
    }),
  "Provider charge": () => {
    expect(rowOf(work, "claim")).toMatchObject(claim);
    expect(figures(m, reader, "confirmed-spend")).toEqual([
      { currency: "USD", total: DOLLAR, count: 1 },
    ]);
    expect(
      fixture.db
        .query(
          "SELECT revision,occurred_ms,merge_ms,conflicted FROM charge WHERE charge_id='one'",
        )
        .get(),
    ).toEqual({
      revision: 5,
      occurred_ms: EARLIER - HOUR,
      merge_ms: EARLIER + HOUR,
      conflicted: 0,
    });
  },
  "Token usage lines": () =>
    expect(rowOf(work, "run")).toMatchObject({
      ...run,
      run: {
        tokens: {
          kind: "measured",
          items: [
            {
              provider: "anthropic",
              inputTokens: 100,
              outputTokens: 10,
              cacheReadTokens: null,
              startedAtMs: EARLIER - HOUR,
              endedAtMs: EARLIER,
            },
          ],
        },
      },
    }),
  "Review submission": () =>
    expect(rowOf(pull, "review", eventIs("event-one"))).toMatchObject({
      source: "forge-history",
      eventId: event('["pull",7]', "event-one"),
      revision: 1,
      occurredAtMs: 900,
      observedAtMs: NOON,
      coverage: "complete",
      externalActorId: "user-one",
      principalId: null,
      details: { event: { reviewId: "one", reviewedHeadSha: sha("a") } },
    }),
  "Review request": () =>
    expect(rowOf(pull, "review", eventIs("asked"))).toMatchObject({
      eventId: event('["pull",7]', "asked"),
      revision: 4,
      occurredAtMs: EARLIER,
      observedAtMs: NOON,
      coverage: "complete",
      externalActorId: "user-two",
      details: { event: { requestId: "request", requestedHeadSha: sha("a") } },
    }),
  "Approval decision": () => {
    pullReport({
      approval: {
        forgeDecision: "approved",
        requirementsDigest: digest("f"),
        decisionChangedAtMs: EARLIER,
        coverage: "complete",
      },
    });
    expect(itemOf(ALPHA.pull).approval).toMatchObject({
      decision: "approved",
      observedAtMs: NOON,
      coverage: "complete",
    });
  },
  "Summary finding": () => {
    const row = rowOf(pull, "finding");
    expect(row).toMatchObject({
      eventId: event('["pull",7]', "review-body", "review-1", "finding-1"),
      revision: 7,
      occurredAtMs: null,
      observedAtMs: NOON,
      coverage: "complete",
      externalActorId: "user-one",
    });
    expect(JSON.stringify(row)).not.toContain("A finding in prose");
  },
  "Thread state": () => {
    const row = rowOf(pull, "thread");
    expect(row).toMatchObject({
      eventId: event('["pull",7]', "thread-1"),
      revision: 8,
      occurredAtMs: EARLIER,
      observedAtMs: NOON,
      coverage: "complete",
      details: { thread: { resolved: false, path: "src/a.ts" } },
    });
    expect(JSON.stringify(row)).not.toContain("A comment");
    expect(itemOf(ALPHA.pull).unresolvedThreadCount).toBe(0);
  },
  "Response proposal": () => {
    const shared = {
      revision: 9,
      occurredAtMs: null,
      observedAtMs: NOON,
      coverage: "complete",
      workId: "alpha",
      attempt: 1,
    };
    expect(work.filter(({ kind }) => kind === "response")).toMatchObject([
      {
        ...shared,
        eventId: event(
          "response",
          "alpha",
          1,
          "finding",
          "review-body",
          "review-1",
          "finding-1",
        ),
        details: { response: { disposition: "deferred" } },
      },
      {
        ...shared,
        eventId: event("response", "alpha", 1, "thread", "thread-1"),
        details: { response: { disposition: "fixed" } },
      },
    ]);
  },
  "Response and reviewer spend": () => {
    expect(rowOf(work, "claim")).toMatchObject(claim);
    expect(figures(m, reader, "reported-spend")).toEqual([
      { currency: "USD", stage: "review", total: DOLLAR, count: 1 },
    ]);
  },
  "Reported check state": () =>
    expect(rowOf(pull, "check")).toMatchObject({
      source: "ci",
      occurredAtMs: null,
      observedAtMs: NOON,
      coverage: "complete",
      details: { observation: { status: "passed", headSha: sha("a") } },
    }),
  "Verification receipt": () =>
    expect(rowOf(work, "receipt")).toMatchObject({
      ...receipt,
      details: { receipt: { treeDigest: digest("2"), outcome: "passed" } },
    }),
  "Check artifact identity": () =>
    expect(rowOf(work, "receipt")).toMatchObject({
      ...receipt,
      details: { receipt: { artifactDigest: digest("4") } },
    }),
  "Applied context": () =>
    expect(rowOf(work, "run")).toMatchObject({
      ...run,
      run: {
        bundles: {
          kind: "measured",
          items: [{ bundleId: "rules", digest: digest("5") }],
        },
      },
    }),
  "Scope revisions and landed range": () => {
    expect(rowOf(issue, "delivery", eventIs("scope"))).toMatchObject(scoped);
    expect(rowOf(pull, "merge")).toMatchObject(landed);
  },
  "Execution identity": () =>
    expect(rowOf(work, "run")).toMatchObject({
      ...run,
      externalActorId: "account-1",
      principalId: null,
      details: {
        execution: {
          procedure: "implement",
          model: "model-a",
          effort: "high",
          durationMs: 60_000,
        },
      },
    }),
  "Parent and child runs": () =>
    expect(rowOf(work, "run")).toMatchObject({
      ...run,
      parentRunId: "parent",
      details: { run: { includesChildren: false } },
    }),
  "Learning signals": () =>
    expect(rowOf(work, "run")).toMatchObject({
      ...run,
      run: {
        signals: [
          {
            signalId: "signal",
            category: "gate",
            summaryDigest: digest("6"),
            artifactId: "report-1",
          },
        ],
      },
    }),
};

test("every stored fact of the matrix has a case", () => {
  expect(storedFacts().length).toBeGreaterThan(20);
  expect(Object.keys(CASES).sort()).toEqual([...storedFacts()].sort());
});

for (const [fact, readBack] of Object.entries(CASES))
  test(`stored fact: ${fact}`, readBack);

test("no measurement keeps the free text of a report", () => {
  expect(JSON.stringify(work)).not.toContain("Free text");
  expect(work.some(({ principalId }) => principalId !== null)).toBe(false);
});

test("a missing token breakdown is absent beside a measured zero", async () => {
  using f = recoveryFixture();
  const hub = await startedHub(f);
  using _hub = hub.hub;
  const person = await hub.grantReader(["owner/repository", "owner/other"]);
  expect(figures(hub, person, "input-tokens")).toEqual([
    { kind: "absent", missing: 0 },
  ]);
  await hub.report(ALPHA);
  expect(figures(hub, person, "input-tokens")).toEqual([
    { kind: "absent", missing: 1 },
  ]);
  expect(rowOf(rows(hub, person), "run").run?.tokens).toEqual({
    kind: "absent",
  });
  await hub.report(BETA, {
    usage: usageOf(lineOf({ inputTokens: 0, outputTokens: 0 })),
  });
  expect(figures(hub, person, "input-tokens")).toEqual([
    { kind: "absent", missing: 1 },
    {
      provider: "anthropic",
      model: "model-a",
      stage: "implement",
      total: 0,
      count: 1,
    },
  ]);
  // The same three answers once the day is over and its totals are stored.
  hub.clock.ms += DAY;
  await hub.settle();
  expect(figures(hub, person, "input-tokens")).toEqual([
    { kind: "absent", missing: 1 },
    {
      provider: "anthropic",
      model: "model-a",
      stage: "implement",
      total: 0,
      count: 1,
    },
  ]);
  expect(figures(hub, person, "cache-read-tokens")).toEqual([
    { kind: "absent", missing: 1 },
    {
      provider: "anthropic",
      model: "model-a",
      stage: "implement",
      kind: "absent",
      missing: 1,
    },
  ]);
});
