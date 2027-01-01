// Scope: how a dispatcher tells the Hub what an attempt used: with each report,
// after the end of an attempt that was stopped, and to an older Hub.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import type { Measured } from "../../packages/dispatcher/src/host/usage.ts";
import {
  hubResults,
  measuredResult,
} from "../../packages/dispatcher/src/publisher/results.ts";
import {
  isLeaseReleaseReply,
  type LeaseReleaseRequest,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import type {
  HostSigner,
  HubClient,
} from "../../packages/protocol/src/hub-client.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  claimedWork,
  LEASE,
  repositories,
  WORK,
} from "./hub-work-result-fixture.ts";
import { publisherScratch } from "./publisher-fixture.ts";

const trusting = { settings: { approval: false } };
const published = { state: "published", pullRequest: 41 } as const;

type Payload = WorkResultRequest["payload"];

const MEASURED: Measured = {
  usage: {
    inputTokens: 40,
    outputTokens: 9,
    cachedInputTokens: 60,
    modelCalls: 3,
    turns: 2,
    tokenBreakdown: [
      {
        provider: "openai",
        model: "real-model",
        stage: "pickup.execute",
        inputTokens: 40,
        outputTokens: 9,
        cacheReadTokens: 60,
        startedAtMs: 1_000,
        endedAtMs: 2_000,
      },
    ],
  },
  runEvidence: {
    runId: "run:lease",
    stage: "pickup.execute",
    coverage: "complete",
    billingClass: "unknown",
    includesChildren: true,
  },
};

/** What the Hub keeps of an attempt's tokens, and what it counts of them. */
const tokensAt = (databasePath: string) => {
  using db = new Database(databasePath, { readonly: true });
  return {
    lines: db.query("SELECT input_tokens AS input FROM token_line").all(),
    runs: db
      .query("SELECT run_id FROM observation WHERE run_id IS NOT NULL")
      .values()
      .flat(),
    details: db
      .query(
        "SELECT json_extract(details,'$.usage.modelCalls') AS calls, json_extract(details,'$.usage.turns') AS turns FROM observation WHERE json_extract(details,'$.usage') IS NOT NULL",
      )
      .all(),
  };
};

test("an attempt that reports its usage with its proposal and its end names one run", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { client, signer } = await claimedWork(hub, scratch);
  const toHub = hubResults(client, signer);
  await using host = publisherScratch();
  const started = host.start({
    ...trusting,
    report: async (result) => {
      await toHub(result);
      // The same report again, as after a lost answer.
      await toHub(result);
      host.reports.push(result);
    },
  });
  const request = {
    ...host.request(host.propose(host.patch())),
    measured: MEASURED,
  };
  expect(await started.publish(request)).toEqual(published);
  expect(host.reports).toMatchObject([
    { resultKind: "proposal", ...MEASURED },
    { resultKind: "terminal", ...MEASURED },
  ]);
  const { lines, runs, details } = tokensAt(hub.config.databasePath);
  // One row for each report, of one run: the Hub's totals count a run once.
  expect(lines).toEqual([{ input: 40 }, { input: 40 }]);
  expect(runs).toEqual(["run:lease", "run:lease"]);
  expect(details).toContainEqual({ calls: 3, turns: 2 });
});

test("an attempt that ended without a report is measured, and its end stays", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { client, signer } = await claimedWork(hub, scratch);
  const grant = {
    workId: WORK,
    attempt: 1,
    leaseId: LEASE,
    evidenceRevision: 1,
  } as Grant;
  const release: LeaseReleaseRequest = {
    kind: "lease.release",
    v: 1,
    id: "release",
    payload: {
      workId: WORK,
      attempt: 1,
      leaseId: LEASE,
      idempotencyKey: "release",
      reason: "stopped",
    },
  };
  await client.signed(
    "/v1/lease/release",
    release,
    signer(),
    isLeaseReleaseReply,
  );
  const terminal = () => {
    using db = new Database(hub.config.databasePath, { readonly: true });
    return db.query("SELECT terminal FROM attempt").values();
  };
  const before = terminal();
  expect(before).toEqual([["released:stopped"]]);
  const toHub = hubResults(client, signer);
  await toHub(measuredResult(grant, MEASURED));
  await toHub(measuredResult(grant, MEASURED));
  expect(terminal()).toEqual(before);
  expect(tokensAt(hub.config.databasePath)).toEqual({
    lines: [{ input: 40 }],
    runs: ["run:lease"],
    details: [{ calls: 3, turns: 2 }],
  });
});

test("a Hub that does not know the newer parts of a report gets it without them", async () => {
  const known: string[][] = [];
  const refusing = (accepts: (payload: Payload) => boolean) =>
    hubResults(
      {
        signed: async (_path: string, { payload }: { payload: Payload }) => {
          const { usage = {} } = payload;
          known.push([...Object.keys(payload), ...Object.keys(usage)]);
          if (!accepts(payload))
            throw new HubRefusal("invalid-request", "Unknown property");
          return {};
        },
      } as unknown as HubClient,
      () => ({}) as HostSigner,
    );
  const report = {
    ...measuredResult(
      {
        workId: WORK,
        attempt: 1,
        leaseId: LEASE,
        evidenceRevision: 1,
      } as Grant,
      MEASURED,
    ),
    executionMeta: { place: "process", procedure: "do-item", model: "m" },
  } as Payload;
  const hasCounts = ({ usage }: Payload) => usage?.modelCalls !== undefined;
  // A Hub that knows the calls keeps them when it does not know the misses.
  const watched = {
    ...report,
    usage: { ...MEASURED.usage, cacheMisses: 1 },
  } as Payload;
  await refusing(({ usage }) => usage?.cacheMisses === undefined)(watched);
  expect(known).toHaveLength(2);
  expect(known[0]).toContain("cacheMisses");
  expect(known[1]).not.toContain("cacheMisses");
  expect(known[1]).toContain("modelCalls");
  known.length = 0;
  // One release back, only the counts are new; two back, also the place.
  await refusing((payload) => !hasCounts(payload))(report);
  expect(known).toHaveLength(2);
  expect(known[1]).toContain("executionMeta");
  expect(known[1]).toContain("tokenBreakdown");
  known.length = 0;
  await refusing((each) => !hasCounts(each) && !each.executionMeta)(report);
  expect(known).toHaveLength(3);
  expect(known[2]).toContain("tokenBreakdown");
  expect(known[2]).not.toContain("turns");
});

test("a Hub that does not know the checks found outside the change gets a repair proposal without them", async () => {
  const sent: Payload[] = [];
  const toHub = hubResults(
    {
      signed: async (_path: string, { payload }: { payload: Payload }) => {
        sent.push(payload);
        if ("unrelatedChecks" in payload)
          throw new HubRefusal("invalid-request", "Unknown property");
        return {};
      },
    } as unknown as HubClient,
    () => ({}) as HostSigner,
  );
  const report = {
    ...measuredResult(
      {
        workId: WORK,
        attempt: 1,
        leaseId: LEASE,
        evidenceRevision: 1,
      } as Grant,
      MEASURED,
    ),
    unrelatedChecks: [],
  } as unknown as Payload;
  await toHub(report);
  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toHaveProperty("unrelatedChecks");
  expect(sent[1]?.usage).toEqual(report.usage);
});
