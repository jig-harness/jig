// Scope: a Hub with work in two repositories, a host that holds an attempt on
// each, and a person who may read one repository or both. Every fact reaches
// storage through the operation that records it in production.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import {
  type BoundRepository,
  type ConfirmedCharge,
  type MeasuredGroup,
  type MeasuredRow,
  type PeriodQuery,
  type RecoveredHubStorage,
  repoPartition,
  type SourceTarget,
  trackerPartition,
  type TrustedRead,
  type TrustedReadCommit,
} from "../../packages/hub/src/storage/index.ts";
import type { WorkResultRequest } from "../../packages/protocol/src/contract/entry.ts";
import { accepted, grant, host } from "./hub-storage-fixture.ts";
import { type Fixture, open, runner } from "./hub-storage-recovery-fixture.ts";
import {
  issueRead,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
const at = (instant: string) =>
  Temporal.Instant.from(instant).epochMilliseconds;
/** Midnight of the first day. Work starts at noon. */
export const DAY_ONE = at("2026-01-10T00:00:00Z");
export const NOON = DAY_ONE + 12 * HOUR;
export const MONTH_ONE = at("2026-01-01T00:00:00Z");
export const MONTH_TWO = at("2026-02-01T00:00:00Z");
const FOREVER = DAY_ONE + 2_000 * DAY;

export const digest = (digit: string) => `sha256:${digit.repeat(64)}`;

export const REPOSITORIES: readonly BoundRepository[] = [
  { repositoryId: "repository", repoId: "owner/repository" },
  { repositoryId: "other", repoId: "owner/other" },
];

/** One repository's issue, pull and work order. */
export interface Delivery {
  readonly workId: string;
  readonly repositoryId: string;
  readonly repo: string;
  readonly issue: SourceTarget;
  readonly pull: SourceTarget;
  readonly leaseId: string;
}

export const deliveryOf = (
  workId: string,
  repositoryId: string,
  digit: string,
): Delivery => ({
  workId,
  repositoryId,
  repo: `owner/${repositoryId}`,
  issue: {
    partition: trackerPartition("tracker"),
    target: JSON.stringify(["team", workId]),
  },
  pull: {
    partition: repoPartition("forge", repositoryId),
    target: '["pull",7]',
  },
  leaseId: digit.repeat(32),
});

export const ALPHA = deliveryOf("alpha", "repository", "a");
export const BETA = deliveryOf("beta", "other", "b");

type Clock = { ms: number };
type Grant = Parameters<RecoveredHubStorage["grantViewer"]>[0];
type Forge = Extract<TrustedRead, { kind: "forge" }>["observation"];
type Tracker = Extract<TrustedRead, { kind: "tracker" }>["observation"];

async function commitRead(
  hub: RecoveredHubStorage,
  target: SourceTarget,
  reads: readonly TrustedRead[],
  nowMs: number,
  rest: Partial<TrustedReadCommit> = {},
) {
  expect(
    await hub.recordTrustedRead(
      readCommit(hub.captureSourceTarget(target), reads, {
        sourceUpdatedAtMs: nowMs,
        ...rest,
      }),
    ),
  ).toEqual(accepted);
  for (;;) {
    const position = hub.nextSourceInvalidation(target.partition);
    if (!position) return;
    expect(await hub.applySourceInvalidation(position)).toEqual(accepted);
    expect(await hub.confirmSourceInvalidation(position, nowMs)).toEqual(
      accepted,
    );
  }
}

export type MeasuredHub = Awaited<ReturnType<typeof measuredHub>>;

/** Open the Hub, or the same Hub again at another path. */
export async function measuredHub(f: Fixture, clock: Clock = { ms: NOON }) {
  const hub = await open(f, { now: () => clock.ms });
  return helpersOf(hub, clock);
}

/** The end of an attempt takes one evaluation, and the next offer another. */
const evaluationOf = (attempt: number) => 2 * attempt;

/** Every report has a key of its own, also one that says the same again. */
let reported = 0;

export function helpersOf(hub: RecoveredHubStorage, clock: Clock) {
  // The fixture provisions generation 1, and each restore advances it with the epoch.
  const authorityGeneration = 1 + hub.fence.recoveryEpoch;
  const helpers = {
    hub,
    clock,

    readPull: (
      work: Delivery,
      facts: Partial<Forge> = {},
      rest: Partial<TrustedReadCommit> = {},
    ) =>
      commitRead(
        hub,
        work.pull,
        [
          {
            ...pullRead({
              repo: work.repo,
              observedAtMs: clock.ms,
              ...facts,
            }),
            repositoryId: work.repositoryId,
          },
        ],
        clock.ms,
        rest,
      ),

    readIssue: (
      work: Delivery,
      facts: Partial<Tracker> = {},
      rest: Partial<TrustedReadCommit> = {},
    ) =>
      commitRead(
        hub,
        work.issue,
        [
          issueRead(
            { itemId: work.workId, observedAtMs: clock.ms, ...facts },
            // An empty name stands for an issue that is bound to none.
            work.repositoryId || undefined,
          ),
        ],
        clock.ms,
        rest,
      ),

    readChecks: (
      work: Delivery,
      checks: Readonly<
        Record<
          string,
          Extract<TrustedRead, { kind: "ci" }>["observation"]["status"]
        >
      >,
      headSha = sha("a"),
    ) =>
      commitRead(
        hub,
        { partition: work.pull.partition, target: `["commit","${headSha}"]` },
        Object.entries(checks).map(([checkName, status]) => ({
          kind: "ci",
          repositoryId: work.repositoryId,
          observation: {
            sourceInstanceId: "forge",
            repo: work.repo,
            provider: "github-actions",
            runId: `run-${checkName}`,
            runAttempt: 1,
            headSha,
            checkName,
            observedAtMs: clock.ms,
            status,
          },
        })),
        clock.ms,
      ),

    /** Offer one attempt on a work order to the runner. */
    async offer(
      work: Delivery,
      attempt = 1,
      on: readonly SourceTarget[] = [work.pull, work.issue],
    ) {
      const inputs = on.map(({ partition, target }) => ({
        partition,
        target,
        watermark: hub.captureSourceTarget({ partition, target }).watermark,
      }));
      const offerId = `${work.workId}-${attempt}`;
      expect(
        await hub.recordWorkOffer({
          ...runner,
          workId: work.workId,
          offerId,
          target: work.workId,
          evidenceRevision: attempt,
          evaluation: evaluationOf(attempt),
          remaining: 5,
          expiresAtMs: FOREVER,
          targets: [
            {
              kind: "branch",
              sourceInstanceId: "forge",
              repositoryId: work.repositoryId,
              ref: `refs/heads/${offerId}`,
            },
          ],
          inputs,
        }),
      ).toEqual(accepted);
      return offerId;
    },

    /** Offer one attempt on a work order to the runner, which claims it. */
    async startAttempt(
      work: Delivery,
      attempt = 1,
      on: readonly SourceTarget[] = [work.pull, work.issue],
    ) {
      const offerId = await helpers.offer(work, attempt, on);
      expect(
        await hub.claimWork({
          ...runner,
          workId: work.workId,
          offerId,
          expectedEvidenceRevision: attempt,
          evaluationGeneration: evaluationOf(attempt),
          authorityGeneration,
          id: `wire-${offerId}`,
          idempotencyKey: `claim-${offerId}`,
          leaseId: work.leaseId,
          expiresAtMs: FOREVER,
        }),
      ).toMatchObject({ ok: true, changed: true });
    },

    report(work: Delivery, result: ReportOverride = {}) {
      reported += 1;
      const {
        resultKind: overrideKind,
        outcome: overrideOutcome,
        roundComparisonMoved,
        approvalId,
        publicationPreview,
        unrelatedChecks,
        ...sharedOverrides
      } = result;
      const {
        resultKind: _kind,
        outcome: _outcome,
        runEvidence,
        ...sent
      } = resultOf(work, {
        completedAtMs: clock.ms,
        ...sharedOverrides,
      });
      const baseFields = {
        ...sent,
        ...(runEvidence ? { runEvidence } : {}),
        idempotencyKey: `report-${reported}`,
      };
      const payload: WorkResultRequest["payload"] =
        overrideKind === "proposal"
          ? {
              ...baseFields,
              ...(approvalId !== undefined ? { approvalId } : {}),
              ...(publicationPreview !== undefined
                ? { publicationPreview }
                : {}),
              ...(unrelatedChecks !== undefined ? { unrelatedChecks } : {}),
              resultKind: "proposal",
              outcome: "proposed",
            }
          : {
              ...baseFields,
              ...(roundComparisonMoved !== undefined
                ? { roundComparisonMoved }
                : {}),
              resultKind: "terminal",
              outcome:
                overrideOutcome && overrideOutcome !== "proposed"
                  ? overrideOutcome
                  : "completed",
            };
      return hub.recordWorkResult({
        id: `report-${reported}`,
        authorityGeneration,
        nowMs: clock.ms,
        hostId: runner.hostId,
        result: payload,
      });
    },

    /** Let upkeep run until it has nothing left to do. */
    async settle() {
      for (const partition of hub.measuredPartitions())
        for (;;) {
          const step = await hub.maintainMeasurements(partition);
          assert(step.ok, "expected upkeep to go on");
          if (!step.changed && !("more" in step)) break;
        }
    },

    /** Grant a person these repositories, and carry the grant to the work. */
    async grantReader(
      repositories: readonly string[],
      capabilities: Grant["capabilities"] = ["work.read"],
    ) {
      const outcome = await hub.grantViewer(
        {
          principalId: "person",
          principalKind: "human",
          expiresAtMs: FOREVER,
          repositories,
          capabilities,
          fleetScope: "all",
        },
        "admin",
      );
      assert(outcome.ok, "expected a viewer grant");
      const carried = await hub.propagateGrant("viewer:person");
      assert(carried.ok, "expected the grant to reach the work partition");
      return {
        subject: "viewer:person",
        grantRevision: outcome.viewer.grantRevision,
        repositories: REPOSITORIES,
      };
    },
  };
  return helpers;
}

export type Reader = Awaited<
  ReturnType<ReturnType<typeof helpersOf>["grantReader"]>
>;

/** A Hub that knows both pulls and issues, with one attempt on each. */
export async function startedHub(f: Fixture, clock: Clock = { ms: NOON }) {
  const m = await measuredHub(f, clock);
  const { hub } = m;
  expect(await hub.addPartition(BETA.pull.partition)).toEqual(accepted);
  expect(
    await hub.recordDirectoryGrant({
      ...grant,
      subject: runner.hostId,
      expiresAtMs: FOREVER,
      destinations: ["work"],
    }),
  ).toEqual(accepted);
  expect(
    await hub.applyDirectoryGrant({
      subject: runner.hostId,
      revision: host.grantRevision,
      destination: "work",
    }),
  ).toEqual(accepted);
  for (const work of [ALPHA, BETA]) {
    await m.readPull(work);
    await m.readIssue(work);
    await m.startAttempt(work);
  }
  return m;
}

type Result = Exclude<
  Extract<WorkResultRequest["payload"], { resultKind: "terminal" }>,
  { outcome: "asked" }
>;
type ProposalResult = Extract<
  WorkResultRequest["payload"],
  { resultKind: "proposal" }
>;
export type ReportOverride = Partial<Omit<Result, "resultKind" | "outcome">> &
  Partial<Omit<ProposalResult, "resultKind" | "outcome">> & {
    readonly resultKind?: "terminal" | "proposal";
    readonly outcome?: Result["outcome"] | ProposalResult["outcome"];
  };
type RunEvidence = NonNullable<Result["runEvidence"]>;

export const runOf = (
  runId: string,
  rest: Partial<RunEvidence> = {},
): RunEvidence => ({
  runId,
  stage: "implement",
  coverage: "complete",
  billingClass: "metered",
  includesChildren: false,
  ...rest,
});

export const resultOf = (
  work: Delivery,
  rest: Partial<Result> = {},
): Result => ({
  idempotencyKey: "result",
  workId: work.workId,
  attempt: 1,
  leaseId: work.leaseId,
  resultKind: "terminal",
  outcome: "completed",
  // Each attempt is offered on an evidence revision of its own.
  evidenceRevision: rest.attempt ?? 1,
  completedAtMs: NOON,
  runEvidence: runOf(`${work.workId}-run`),
  ...rest,
});

type Line = NonNullable<Result["usage"]>["tokenBreakdown"][number];

export const lineOf = (rest: Partial<Line> = {}): Line => ({
  provider: "anthropic",
  model: "model-a",
  stage: "implement",
  inputTokens: 100,
  outputTokens: 10,
  startedAtMs: NOON - HOUR,
  endedAtMs: NOON,
  ...rest,
});

export const usageOf = (
  ...lines: readonly Line[]
): NonNullable<Result["usage"]> => ({
  inputTokens: lines.reduce((sum, line) => sum + line.inputTokens, 0),
  outputTokens: lines.reduce((sum, line) => sum + line.outputTokens, 0),
  tokenBreakdown: [...lines],
});

export const DOLLAR = 1_000_000;

type Claim = NonNullable<RunEvidence["charges"]>[number];

export const claimOf = (
  chargeId: string,
  rest: Partial<Claim> = {},
): Claim => ({
  provider: "engine",
  accountId: "bill",
  chargeId,
  revision: 1,
  amountMicros: DOLLAR,
  currency: "USD",
  occurredAtMs: NOON,
  ...rest,
});

/** The charge a claim names, once its account and its work are verified. */
export const confirmedOf = (work: Delivery, claim: Claim): ConfirmedCharge => ({
  ...claim,
  workId: work.workId,
});

export function totals(
  { hub }: Pick<MeasuredHub, "hub">,
  reader: Reader,
  measure: PeriodQuery["measure"],
  startMs = DAY_ONE,
  resolution: PeriodQuery["resolution"] = "day",
): readonly MeasuredGroup[] {
  const answer = hub.measurementTotals(reader, {
    resolution,
    startMs,
    measure,
  });
  assert(answer.ok, "expected the reader's totals");
  return answer.groups;
}

/** The figures of a measure without its histogram, by dimensions. */
export const figures = (
  ...query: Parameters<typeof totals>
): readonly Readonly<Record<string, string | number>>[] =>
  totals(...query).map(({ dimensions, value }) => ({
    ...dimensions,
    ...(value.kind === "measured"
      ? { total: value.total, count: value.count }
      : value),
  }));

export function rows(
  { hub }: Pick<MeasuredHub, "hub">,
  reader: Reader,
  partition = "work",
): readonly MeasuredRow[] {
  const answer = hub.measurementRows(reader, {
    partition,
    fromMs: 0,
    toMs: FOREVER,
    limit: 500,
  });
  assert(answer.ok, "expected the reader's rows");
  expect(answer.more).toBe(false);
  return answer.rows;
}

export const rowOf = (
  found: readonly MeasuredRow[],
  kind: MeasuredRow["kind"],
  test: (row: MeasuredRow) => boolean = () => true,
): MeasuredRow => {
  const row = found.find((each) => each.kind === kind && test(each));
  assert(row, `expected a ${kind} row`);
  return row;
};

/** Every table that measurement writes. */
export const MEASUREMENT_TABLES = [
  "observation",
  "token_line",
  "applied_bundle",
  "learning_signal",
  "charge",
  "period_summary",
  "trimmed_evidence",
  "measurement_progress",
  "measurement_erasure",
];
