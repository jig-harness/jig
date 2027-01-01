// Scope: an issue of a source that is neither GitHub nor Linear goes through
// offer, lease and claim in the Hub, an offer stored without the source instance
// claims under the key that names it, and the dispatcher refuses a source it has
// no tracker for instead of sending it down another tracker's path.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { hostAttempts } from "../../packages/dispatcher/src/host/attempt.ts";
import type { Runner } from "../../packages/dispatcher/src/host/config.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { followupTrackerFor } from "../../packages/dispatcher/src/publisher/linear-tracker.ts";
import type {
  PublisherSettings,
  tokenUse,
} from "../../packages/dispatcher/src/publisher/settings.ts";
import {
  pickupTerms,
  trackerIssueWork,
} from "../../packages/hub/src/program/issue-offers.ts";
import {
  mayMoveTo,
  mayPark,
  mayWrite,
} from "../../packages/hub/src/storage/followup.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { openDisk } from "./dispatcher-loop-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { stubRunners } from "./hub-linear-e2e-harness.ts";
import {
  claim,
  type Offers,
  openOffers,
  REPO,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

const SITE = "fake.site-1";
const PROJECT = "10000";
const ISSUE = "10042";
const FAKE_WORK = `issue:${SITE}:${PROJECT}:${ISSUE}`;
const JIRA_WORK = "issue:jira.11111111-2222-3333-4444-555555555555:10001:20001";
const FAKE = trackerIssueWork(SITE, PROJECT, ISSUE, {
  sourceInstanceId: FORGE,
  repositoryId: String(REPO_ID),
});

/** Record a read of the fake issue as the intake does. */
async function readFake(offers: Offers) {
  const { hub } = offers.hub;
  expect((await hub.addPartition(trackerPartition(SITE))).ok).toBe(true);
  const { source } = FAKE;
  const read = await hub.recordTrustedRead({
    captured: hub.captureSourceTarget(source),
    sourceUpdatedAtMs: offers.scratch.clock.now(),
    coverage: "complete",
    links: [],
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: String(REPO_ID),
        observation: {
          sourceInstanceId: SITE,
          namespace: PROJECT,
          itemId: ISSUE,
          issueKey: "PROJ-42",
          title: "An issue of a third source",
          state: "open",
          workflowState: "queued",
          issueLabels: [],
          blockedBy: [],
          observedAtMs: offers.scratch.clock.now(),
        },
      },
    ],
  });
  expect(read.ok).toBe(true);
  const { watermark } = hub.captureSourceTarget(source);
  const position = { ...source, watermark };
  expect((await hub.applySourceInvalidation(position)).ok).toBe(true);
  const nowMs = offers.scratch.clock.now();
  expect((await hub.confirmSourceInvalidation(position, nowMs)).ok).toBe(true);
}

function offerFake(offers: Offers, offerId: string) {
  const { hub } = offers.hub;
  const { watermark } = hub.captureSourceTarget(FAKE.source);
  const [host] = hub.enrollments();
  if (!host) throw new HubFixtureError("no host is enrolled");
  return hub.offerWork(
    pickupTerms(FAKE, host, {
      offerId,
      watermark,
      repo: REPO,
      number: ISSUE,
      baseBranch: "main",
      baseSha: "a".repeat(40),
    }),
  );
}

test("an issue of a third source is offered, leased and claimed once", async () => {
  await using offers = await openOffers({ sourceInstanceClaimKeys: true });
  await offers.join();
  await readFake(offers);
  expect(await offerFake(offers, "e".repeat(32))).toMatchObject({ ok: true });
  const served = await offers.feed.poll(null);
  expect(await claim(offers, served)).toMatchObject({
    ok: true,
    value: { workId: FAKE_WORK, attempt: 1 },
  });
  using db = new Database(offers.hub.config.databasePath);
  expect(
    db
      .query(
        "SELECT resource_id FROM exclusive_target WHERE resource_kind='tracker-assignment'",
      )
      .values(),
  ).toEqual([[JSON.stringify([SITE, PROJECT, ISSUE])]]);
  expect(await offerFake(offers, "f".repeat(32))).toEqual({
    ok: false,
    code: "already-claimed",
  });
});

test("an offer stored under the earlier key claims the key that names its source", async () => {
  await using offers = await openOffers({ sourceInstanceClaimKeys: true });
  await offers.join();
  await offers.dispatch();
  const served = await offers.feed.poll(null);
  using db = new Database(offers.hub.config.databasePath);
  const targets = db
    .query<{ kind: string; id: string }, []>(
      `SELECT json_extract(t.value,'$.kind') AS kind,json_extract(t.value,'$.id') AS id
        FROM offer, json_each(offer.payload,'$.targets') AS t`,
    )
    .all();
  const earlier = targets.map((target) =>
    target.kind === "tracker-assignment"
      ? { ...target, id: JSON.stringify([String(REPO_ID), "12"]) }
      : target,
  );
  expect(earlier).not.toEqual(targets);
  db.run("UPDATE offer SET payload=json_set(payload,'$.targets',json(?))", [
    JSON.stringify(earlier),
  ]);
  expect(await claim(offers, served)).toMatchObject({
    ok: true,
    value: { workId: WORK_ID, attempt: 1 },
  });
  expect(
    db
      .query(
        "SELECT resource_id FROM exclusive_target WHERE resource_kind='tracker-assignment'",
      )
      .values(),
  ).toEqual([[JSON.stringify([FORGE, String(REPO_ID), "12"])]]);
});

const NO_FAKE = "Unsupported source: this host has no tracker of kind fake";
const runner: Runner = {
  name: "claude",
  kind: "claude",
  model: "claude-sonnet-5-5",
  procedure: "do-item",
  minutes: 45,
  slots: 1,
};

test.each([
  [
    "pickup",
    FAKE_WORK,
    { targetKind: "pickup", itemId: ISSUE, baseSha: "a".repeat(40) },
    NO_FAKE,
  ],
  [
    "pickup",
    JIRA_WORK,
    { targetKind: "pickup", itemId: "20001", baseSha: "a".repeat(40) },
    "This host has no settings for this issue's tracker",
  ],
  [
    "followup.execute",
    "pull:github.com:1001:8",
    {
      targetKind: "followup",
      prNumber: 8,
      mergeSha: "a".repeat(40),
      owedArms: ["tracker"],
      issueWorkId: JIRA_WORK,
    },
    "This host cannot settle a Jira issue after its merge",
  ],
  [
    "followup.execute",
    "pull:github.com:1001:7",
    {
      targetKind: "followup",
      prNumber: 7,
      mergeSha: "a".repeat(40),
      owedArms: ["tracker"],
      issueWorkId: FAKE_WORK,
    },
    NO_FAKE,
  ],
])(
  "the dispatcher refuses a %s that it cannot do for the source before it claims",
  async (actionKind, workId, target, reason) => {
    let claimed = 0;
    let linearCalls = 0;
    const events: { event: string; details?: object }[] = [];
    const linear = new Proxy(
      {},
      {
        get: () => () => {
          linearCalls += 1;
          throw new HubFixtureError("must not reach Linear");
        },
      },
    );
    const attempts = hostAttempts(
      {
        linear: linear as never,
        ownIssues: async () => new Set(),
        config: {
          runners: [runner],
          repositories: { [REPO]: process.cwd() },
          registries: {},
          attempts: "/tmp/unused-attempts",
          unpublished: "/tmp/unused-unpublished",
          git: "/usr/bin/git",
          gh: "/usr/bin/gh",
          harness: {
            program: "/usr/bin/true",
            manifestDigest: "a".repeat(64),
            packageDigest: "b".repeat(64),
          },
          isPaused: () => false,
        } as never,
        hub: {
          claim: async () => {
            claimed += 1;
            throw new HubFixtureError("must not claim");
          },
        } as never,
        slots: {} as never,
        disk: openDisk(),
        ledger: {} as never,
        finish: async () => undefined,
        clock: {
          now: () => 1_765_900_000_000,
          sleep: async () => undefined,
        } as never,
        log: (event, details) =>
          events.push({ event, ...(details ? { details } : {}) }),
      },
      openSeats(
        { runners: [runner], limit: 1 },
        () => true,
        () => undefined,
      ),
      stubRunners(),
      new AbortController().signal,
    );
    const result = await attempts.take({
      streamSeq: 1,
      offerId: "offer-fake",
      workId,
      repo: REPO,
      actionKind,
      target,
      evidenceRevision: 1,
      evaluationGeneration: 1,
      grantRevision: 1,
      offerExpiresAtMs: 1_765_900_600_000,
    } as never);
    expect(result).toEqual({ reason: "tool-mismatch", legacy: "refused" });
    expect({ claimed, linearCalls }).toEqual({ claimed: 0, linearCalls: 0 });
    expect(events).toContainEqual({
      event: "not-claimed",
      details: {
        workId,
        reason,
      },
    });
  },
);

test("nothing writes to the tracker of an unsupported source", () => {
  expect(mayMoveTo(SITE, "Done")).toBe(false);
  expect(
    mayPark(SITE, { targetState: "Parked", removeLabels: [] }, undefined),
  ).toBe(false);
  const digest = `sha256:${"d".repeat(64)}`;
  for (const [sourceInstanceId, allowed] of [
    ["github.com", true],
    ["org", true],
    [SITE, false],
  ] as const) {
    const issue = { sourceInstanceId, itemId: ISSUE };
    const place = { ...issue, bindingAuthorityGeneration: 1 };
    for (const target of [
      { ...place, action: "comment", bodyDigest: digest },
      { ...place, action: "operator-comment", bodyDigest: digest },
      {
        ...place,
        action: "create-followup",
        titleDigest: digest,
        bodyDigest: digest,
      },
    ] as const)
      expect(mayWrite(issue, target)).toBe(allowed);
  }
  expect(() =>
    followupTrackerFor(
      {
        forge: { api: "http://127.0.0.1", git: "http://127.0.0.1" },
      } as unknown as PublisherSettings,
      REPO,
      { issueWorkId: FAKE_WORK },
      (() => "sample") as ReturnType<typeof tokenUse.of>,
    ),
  ).toThrow("Unsupported source");
});
