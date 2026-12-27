// Scope: parity and between-slice access enforcement for `health.totals`.
// Proves exact match with `main` across every day, median, empty days, viewers,
// time zones, late Hub-opened merges, and Hub reopen; and proves event-loop
// yielding plus immediate refusal on rights/visibility changes between slices.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import type { ViewerCapability } from "@jig/protocol/contract";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  CYCLE_MEDIAN_HEADER,
  HEALTH_TOTALS_PATH,
  type HealthMeasuredValue,
  type HealthMedianValue,
  type HealthTotalsReply,
  isHealthTotalsReply,
} from "../../packages/protocol/src/health-totals.ts";
import { totalsReader } from "../../packages/hub/src/adapters/viewer/measurement-reader.ts";
import type {
  MeasuredGroup,
  MeasuredValue,
  MedianValue,
} from "../../packages/hub/src/storage/index.ts";
import {
  DAY_MS,
  dayOf,
} from "../../packages/hub/src/storage/measurement/periods.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import {
  pullRead,
  readCommit,
  sha,
} from "../design/hub-storage-read-fixture.ts";
import { chainLink } from "../design/hub-storage-recovery-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";
import {
  ALICE,
  ask,
  bearer,
  browser,
  frame,
  issue,
  principalOfAlice,
  tokens,
} from "./hub-viewer-requests.ts";

const ALPHA = { repositoryId: "11001", repoId: "sample/alpha" };
const BETA = { repositoryId: "11002", repoId: "sample/beta" };
const GAMMA = { repositoryId: "11003", repoId: "sample/gamma" };
const ALL_REPOS = [ALPHA, BETA, GAMMA] as const;
const TRACKER = "tracker:github.com";
const HOUR = 3_600_000;

type TestHub = Awaited<ReturnType<typeof openHub>>;
interface HostActor {
  readonly hostId: string;
  readonly boot: string;
  readonly grantRevision: number;
  seq: number;
  tip: string;
}

let hexSeq = 1;
const hex32 = () => (hexSeq++).toString(16).padStart(32, "0");

async function joinHost(
  scratch: ReturnType<typeof enrollmentScratch>,
  hub: TestHub,
): Promise<HostActor> {
  const enrolled = await openHost(scratch, hub).join();
  return {
    hostId: enrolled.hostId,
    boot: enrolled.incarnation,
    grantRevision: enrolled.grantRevision,
    seq: 0,
    tip: journalGenesis({
      instanceId: hub.pin.instanceId,
      hostId: enrolled.hostId,
      incarnation: enrolled.incarnation,
    }),
  };
}

/** Reference implementation matching `main`'s synchronous `health.totals` math. */
function referenceHealthTotals(
  hub: TestHub,
  repositories: readonly (typeof ALPHA)[],
  access: Parameters<typeof totalsReader>[0],
  days: 7 | 14,
  nowMs: number,
  wantMedian: boolean,
) {
  const combined = (groups: readonly MeasuredGroup[]): HealthMeasuredValue => {
    const wire = (v: MeasuredValue): HealthMeasuredValue =>
      v.kind === "measured"
        ? {
            kind: "measured",
            total: v.total,
            count: v.count,
            missing: v.missing,
          }
        : v;
    const [sole] = groups;
    if (groups.length === 1 && sole) return wire(sole.value);
    let [total, count, missing] = [0, 0, 0];
    let withdrawnAtMs: number | undefined;
    for (const { value: v } of groups) {
      if (v.kind === "withheld") return { kind: "withheld" };
      if (v.kind === "withdrawn")
        withdrawnAtMs = Math.max(withdrawnAtMs ?? 0, v.atMs);
      else if (v.kind === "absent") missing += v.missing;
      else {
        total += v.total;
        count += v.count;
        missing += v.missing;
      }
    }
    if (withdrawnAtMs !== undefined)
      return { kind: "withdrawn", atMs: withdrawnAtMs };
    if (!Number.isSafeInteger(total)) return { kind: "withheld" };
    return count === 0
      ? { kind: "absent", missing }
      : { kind: "measured", total, count, missing };
  };
  const reader = totalsReader(access, repositories);
  const today = dayOf(nowMs);
  const cycles = hub.hub.cycleTimes(reader, {
    days,
    lastDayMs: today,
    median: wantMedian,
  });
  if (!cycles.ok)
    throw new Error(`reference cycleTimes failed: ${cycles.code}`);
  let [covers, keptFromMs]: [readonly string[], number] = [[], 0];
  const series = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const dayStartMs = today - offset * DAY_MS;
    const m = hub.hub.measurementTotals(reader, {
      resolution: "day",
      startMs: dayStartMs,
      measure: "merges",
    });
    const d = hub.hub.measurementTotals(reader, {
      resolution: "day",
      startMs: dayStartMs,
      measure: "attempt-duration-ms",
    });
    if (!m.ok || !d.ok) throw new Error("reference measurementTotals failed");
    ({ covers, keptFromMs } = m);
    series.push({
      dayStartMs,
      merges: combined(m.groups),
      cycleTimeMs: combined(cycles.series[days - 1 - offset] ?? []),
      agentDurationMs: combined(d.groups),
    });
  }
  const firstMerge = hub.hub.firstMergeSeen(reader);
  if (!firstMerge.ok) throw new Error("reference firstMergeSeen failed");
  const wireMed = (v: MedianValue): HealthMedianValue => v;
  return {
    days,
    covers: [...covers],
    keptFromMs,
    firstMergeSeenAtMs: firstMerge.atMs,
    series,
    ...(cycles.median ? { cycleMedian: wireMed(cycles.median) } : {}),
  };
}

async function recordMerge(
  hub: TestHub,
  repo: typeof ALPHA,
  prNumber: number,
  mergedAtMs: number,
  eventId = "merge",
) {
  const partition = repoPartition("github.com", repo.repositoryId);
  const target = JSON.stringify(["pull", prNumber]);
  const read = {
    ...pullRead({
      sourceInstanceId: "github.com",
      repo: repo.repoId,
      prNumber,
      observedAtMs: mergedAtMs,
      state: "merged",
      landed: {
        eventId,
        revision: 1,
        occurredAtMs: mergedAtMs,
        beforeSha: sha("a"),
        afterSha: sha("b"),
      },
    }),
    repositoryId: repo.repositoryId,
  };
  expect(
    await hub.hub.recordTrustedRead(
      readCommit(hub.hub.captureSourceTarget({ partition, target }), [read], {
        sourceUpdatedAtMs: mergedAtMs,
      }),
    ),
  ).toMatchObject({ ok: true });
}

async function settleEffectStep(
  hub: TestHub,
  host: HostActor,
  opts: {
    workId: string;
    leaseId: string;
    tag: string;
    kind: "launch" | "git.push" | "forge.write";
    target: Record<string, unknown>;
    proof: Record<string, unknown>;
    patchDigest?: string;
    atMs: number;
    deadlineMs: number;
  },
) {
  const [res, inv] = [hex32(), hex32()];
  const base = {
    hostId: host.hostId,
    boot: host.boot,
    grantRevision: host.grantRevision,
    authorityGeneration: 1,
    workId: opts.workId,
    attempt: 1,
    leaseId: opts.leaseId,
    reservationId: res,
    invocationId: inv,
  };
  expect(
    await hub.hub.reserveEffect({
      ...base,
      id: `wr-${opts.tag}`,
      idempotencyKey: `r-${opts.tag}`,
      effectKind: opts.kind,
      target: opts.target as never,
      effectDigest: effectDigest({
        effectKind: opts.kind,
        workId: opts.workId,
        attempt: 1,
        target: opts.target as never,
      }),
      expectedEvidenceRevision: 1,
      evidenceDeadlineAtMs: opts.deadlineMs,
      nowMs: opts.atMs,
    }),
  ).toMatchObject({ ok: true });
  host.seq += 1;
  const link = chainLink(host.seq, host.tip, "consume-pending", res, inv);
  host.tip = link.entryDigest;
  expect(
    await hub.hub.consumeEffect({
      ...base,
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
      id: `wc-${opts.tag}`,
      ...(opts.patchDigest ? { patchDigest: opts.patchDigest } : {}),
      expectedEvidenceRevision: 1,
      nowMs: opts.atMs,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.hub.settleEffect(
      {
        ...base,
        id: `ws-${opts.tag}`,
        idempotencyKey: `s-${opts.tag}`,
        nowMs: opts.atMs + 1000,
      },
      { resolution: "confirmed-applied", appliedProof: opts.proof as never },
    ),
  ).toMatchObject({ ok: true });
  if (opts.kind === "launch") {
    expect(
      await hub.hub.settleEffect(
        {
          ...base,
          id: `we-${opts.tag}`,
          idempotencyKey: `e-${opts.tag}`,
          nowMs: opts.atMs + 2000,
        },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "launch-exited",
            workerRunId: String(opts.proof.workerRunId),
            exitCode: 0,
            zeroLiveProcesses: true,
            exitedAtMs: opts.atMs + 2000,
          },
        },
      ),
    ).toMatchObject({ ok: true });
  }
}

async function recordHubOpenedMerge(
  hub: TestHub,
  host: HostActor,
  opts: {
    repo: typeof ALPHA;
    prNumber: number;
    startedAtMs: number;
    mergedAtMs: number;
    durationMs?: number;
    extraRepos?: readonly (typeof ALPHA)[];
    tag: string;
  },
) {
  const { repo, prNumber, startedAtMs, mergedAtMs, tag } = opts;
  const issueWorkId = `issue:github.com:${repo.repositoryId}:${prNumber}`;
  const inputs = [];
  for (const r of [repo, ...(opts.extraRepos ?? [])]) {
    const p = repoPartition("github.com", r.repositoryId);
    const t = JSON.stringify(["pull", prNumber]);
    const cap = hub.hub.captureSourceTarget({ partition: p, target: t });
    const read = {
      ...pullRead({
        sourceInstanceId: "github.com",
        repo: r.repoId,
        prNumber,
        observedAtMs: startedAtMs,
        state: "open",
      }),
      repositoryId: r.repositoryId,
    };
    expect(
      await hub.hub.recordTrustedRead(
        readCommit(cap, [read], { sourceUpdatedAtMs: startedAtMs }),
      ),
    ).toMatchObject({ ok: true });
    for (;;) {
      const pos = hub.hub.nextSourceInvalidation(p);
      if (!pos) break;
      await hub.hub.applySourceInvalidation(pos);
      await hub.hub.confirmSourceInvalidation(pos, startedAtMs);
    }
    inputs.push({
      partition: p,
      target: t,
      watermark: hub.hub.captureSourceTarget({ partition: p, target: t })
        .watermark,
    });
  }
  const [offerId, leaseId] = [`offer-${tag}`, hex32()];
  const actor = {
    hostId: host.hostId,
    boot: host.boot,
    grantRevision: host.grantRevision,
  };
  expect(
    await hub.hub.recordWorkOffer({
      ...actor,
      workId: issueWorkId,
      offerId,
      target: issueWorkId,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 5,
      expiresAtMs: mergedAtMs + 60 * DAY_MS,
      targets: [
        {
          kind: "branch",
          sourceInstanceId: "github.com",
          repositoryId: repo.repositoryId,
          ref: `refs/heads/work-${tag}`,
        },
      ],
      inputs,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.hub.claimWork({
      ...actor,
      workId: issueWorkId,
      offerId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      authorityGeneration: 1,
      id: `wcl-${tag}`,
      idempotencyKey: `cl-${tag}`,
      leaseId,
      nowMs: startedAtMs,
      expiresAtMs: mergedAtMs + 60 * DAY_MS,
    }),
  ).toMatchObject({ ok: true });
  await settleEffectStep(hub, host, {
    workId: issueWorkId,
    leaseId,
    tag: `l-${tag}`,
    kind: "launch",
    target: {
      workflow: "pickup",
      model: "model-a",
      workspaceDigest: `sha256:${"1".repeat(64)}`,
      bindingAuthorityGeneration: 1,
    },
    proof: { kind: "launch-started", workerRunId: `run-${tag}`, startedAtMs },
    atMs: startedAtMs,
    deadlineMs: mergedAtMs + 60 * DAY_MS,
  });
  const patchDigest = `sha256:${"a".repeat(64)}`;
  expect(
    await hub.hub.recordWorkResult({
      id: `wprop-${tag}`,
      authorityGeneration: 1,
      nowMs: startedAtMs + 2500,
      hostId: host.hostId,
      result: {
        idempotencyKey: `prop-${tag}`,
        workId: issueWorkId,
        attempt: 1,
        leaseId,
        resultKind: "proposal",
        outcome: "proposed",
        evidenceRevision: 1,
        patchDigest,
        completedAtMs: startedAtMs + 2500,
      },
    }),
  ).toMatchObject({ ok: true });
  await settleEffectStep(hub, host, {
    workId: issueWorkId,
    leaseId,
    tag: `p-${tag}`,
    kind: "git.push",
    patchDigest,
    target: {
      repo: repo.repoId,
      branch: `work-${tag}`,
      expectedHeadSha: null,
      expectedNewHeadSha: sha("a"),
      patchDigest,
      bindingAuthorityGeneration: 1,
    },
    proof: {
      kind: "git-push-applied",
      observedCommitSha: sha("a"),
      observedAtMs: startedAtMs + 3000,
    },
    atMs: startedAtMs + 3000,
    deadlineMs: mergedAtMs + 60 * DAY_MS,
  });
  await settleEffectStep(hub, host, {
    workId: issueWorkId,
    leaseId,
    tag: `o-${tag}`,
    kind: "forge.write",
    target: {
      action: "pr-open",
      repo: repo.repoId,
      baseBranch: "main",
      headBranch: `work-${tag}`,
      titleDigest: `sha256:${"b".repeat(64)}`,
      bodyDigest: `sha256:${"c".repeat(64)}`,
      bindingAuthorityGeneration: 1,
    },
    proof: {
      kind: "forge-write-applied",
      forgeRecordId: String(prNumber),
      pullRequest: {
        repo: repo.repoId,
        headBranch: `work-${tag}`,
        baseBranch: "main",
        headCommitSha: sha("a"),
      },
      observedAtMs: startedAtMs + 5000,
    },
    atMs: startedAtMs + 5000,
    deadlineMs: mergedAtMs + 60 * DAY_MS,
  });
  if (opts.durationMs !== undefined) {
    expect(
      await hub.hub.recordWorkResult({
        id: `wres-${tag}`,
        authorityGeneration: 1,
        nowMs: mergedAtMs,
        hostId: host.hostId,
        result: {
          idempotencyKey: `term-${tag}`,
          workId: issueWorkId,
          attempt: 1,
          leaseId,
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: 1,
          executionMeta: {
            procedure: "pickup",
            model: "model-a",
            exitCode: 0,
            durationMs: opts.durationMs,
          },
          completedAtMs: mergedAtMs,
        },
      }),
    ).toMatchObject({ ok: true });
  }
  await recordMerge(hub, repo, prNumber, mergedAtMs, `merge-${tag}`);
}

/** The figures for ALPHA and BETA, worked out by hand from the merges that the
 * parity test records. Nothing of the Hub's own reading goes into them. */
function expectRecordedFigures(
  { series, cycleMedian, firstMergeSeenAtMs }: HealthTotalsReply["payload"],
  today: number,
) {
  const MINUTE = 60_000;
  const none: HealthMeasuredValue = { kind: "absent", missing: 0 };
  const sum = (
    total: number,
    count: number,
    missing = 0,
  ): HealthMeasuredValue => ({
    kind: "measured",
    total,
    count,
    missing,
  });
  const recorded = new Map<number, HealthMeasuredValue[]>([
    [10, [sum(1, 1), sum(2 * HOUR, 1), sum(20 * MINUTE, 1)]],
    [6, [sum(1, 1), sum(5 * HOUR, 1), sum(30 * MINUTE, 1)]],
    // Nobody launched work for this one.
    [1, [sum(1, 1), { kind: "absent", missing: 1 }, none]],
    [0, [sum(3, 3), sum(4 * HOUR + 7 * HOUR, 2, 1), sum(55 * MINUTE, 2)]],
  ]);
  expect(
    series.map(({ dayStartMs, merges, cycleTimeMs, agentDurationMs }) => [
      dayStartMs,
      [merges, cycleTimeMs, agentDurationMs],
    ]),
  ).toEqual(
    Array.from({ length: 14 }, (_, i) => 13 - i).map((ago) => [
      today - ago * DAY_MS,
      recorded.get(ago) ?? [none, none, none],
    ]),
  );
  // Of 2, 4, 5 and 7 hours.
  expect(cycleMedian).toEqual({
    kind: "measured",
    medianMs: 4.5 * HOUR,
    count: 4,
    missing: 2,
  });
  expect(firstMergeSeenAtMs).toBe(today - 10 * DAY_MS + 3 * HOUR);
}

test("health.totals matches main across every day, median, empty days, viewers, time zones, late openings, and reopen", async () => {
  using scratch = enrollmentScratch();
  const today = dayOf(scratch.clock.now()) + 12 * DAY_MS;
  const setClock = (atMs: number) =>
    scratch.advance(atMs - scratch.clock.now());
  const openOpts = { repositories: [...ALL_REPOS] };
  const hub1 = await openHub(scratch, "health-totals-parity", openOpts);
  for (const repo of ALL_REPOS)
    await hub1.hub.addPartition(repoPartition("github.com", repo.repositoryId));
  const host = await joinHost(scratch, hub1);

  const past = [
    { repo: ALPHA, prNumber: 101, d: 10, dur: 1_200_000, h: 3, tag: "a101" },
    { repo: BETA, prNumber: 102, d: 6, dur: 1_800_000, h: 6, tag: "b102" },
    { repo: GAMMA, prNumber: 103, d: 3, dur: undefined, h: 4, tag: "g103" },
  ] as const;
  for (const p of past) {
    setClock(today - p.d * DAY_MS + HOUR);
    await recordHubOpenedMerge(hub1, host, {
      repo: p.repo,
      prNumber: p.prNumber,
      startedAtMs: today - p.d * DAY_MS + HOUR,
      mergedAtMs: today - p.d * DAY_MS + p.h * HOUR,
      ...(p.dur ? { durationMs: p.dur } : {}),
      tag: p.tag,
    });
  }
  setClock(today - DAY_MS + 2 * HOUR);
  await recordMerge(hub1, ALPHA, 104, today - DAY_MS + 2 * HOUR, "m104");

  // 23:30 UTC: America/Los_Angeles (16:30) and Asia/Tokyo (08:30 next day)
  // disagree on local calendar day, proving UTC day boundaries match main.
  setClock(today + 23 * HOUR + 30 * 60_000);
  for (const p of hub1.hub.measuredPartitions()) {
    for (let step = 0; step < 30; step += 1) {
      const out = await hub1.hub.maintainMeasurements(p);
      if (!out.ok || (!out.changed && !("more" in out && out.more))) break;
    }
  }

  await recordHubOpenedMerge(hub1, host, {
    repo: ALPHA,
    prNumber: 201,
    startedAtMs: today + HOUR,
    mergedAtMs: today + 5 * HOUR,
    durationMs: 900_000,
    tag: "a201",
  });
  await recordHubOpenedMerge(hub1, host, {
    repo: ALPHA,
    prNumber: 202,
    startedAtMs: today + 2 * HOUR,
    mergedAtMs: today + 9 * HOUR,
    durationMs: 2_400_000,
    extraRepos: [BETA],
    tag: "ab202",
  });
  await recordMerge(hub1, BETA, 203, today + 4 * HOUR, "m203");
  expect(await hub1.hub.purgeMeasurements(GAMMA)).toMatchObject({ ok: true });

  const checkViewer = async (
    hub: TestHub,
    repos: readonly (typeof ALPHA)[],
    tz: string,
    atMs: number,
  ) => {
    const prevTz = process.env.TZ;
    process.env.TZ = tz;
    setClock(atMs);
    let widest: HealthTotalsReply["payload"] | undefined;
    try {
      await hub.admin.allowViewer({
        viewer: ALICE,
        capabilities: ["work.read", "health.read"],
        repositories: repos.map((r) => r.repoId),
        fleetScope: "all",
        lifetimeMs: 90 * DAY_MS,
        actor: "operator",
      });
      const session = await browser(hub);
      for (const days of [7, 14] as const) {
        for (const wantMedian of [false, true]) {
          const headers = wantMedian
            ? { ...session, [CYCLE_MEDIAN_HEADER]: "1" }
            : session;
          const res = await ask(
            hub,
            "feed",
            HEALTH_TOTALS_PATH,
            headers,
            frame("health.totals", { days }),
          );
          expect(res.status).toBe(200);
          const payload =
            res.payload as unknown as HealthTotalsReply["payload"];
          expect(
            isHealthTotalsReply({
              kind: "health.totals",
              v: 1,
              id: "r",
              replyTo: "q",
              payload,
            }),
          ).toBe(true);
          const expected = referenceHealthTotals(
            hub,
            ALL_REPOS,
            {
              instanceId: hub.pin.instanceId,
              principalId: principalOfAlice,
              principalKind: "human" as const,
              audience: "browser" as const,
              grantRevision: payload.grantRevision,
              grantExpiresAtMs: payload.grantExpiresAtMs,
              scopeDigest: payload.scopeDigest,
              capabilities: ["work.read", "health.read"] as const,
              repositories: repos.map((r) => r.repoId),
              fleetScope: "all" as const,
              teamIds: [],
              visibleHostIds: [],
            },
            days,
            payload.serverTimeMs,
            wantMedian,
          );
          expect({
            days: payload.days,
            covers: payload.covers,
            keptFromMs: payload.keptFromMs,
            firstMergeSeenAtMs: payload.firstMergeSeenAtMs,
            series: payload.series,
            ...(payload.cycleMedian !== undefined
              ? { cycleMedian: payload.cycleMedian }
              : {}),
          }).toEqual(expected);
          widest = payload;
        }
      }
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
    assert(widest);
    return widest;
  };

  try {
    await checkViewer(hub1, ALL_REPOS, "UTC", today + 23 * HOUR + 30 * 60_000);
    expectRecordedFigures(
      await checkViewer(
        hub1,
        [ALPHA, BETA],
        "America/Los_Angeles",
        today + 23 * HOUR + 30 * 60_000,
      ),
      today,
    );
    await checkViewer(
      hub1,
      [ALPHA],
      "Asia/Tokyo",
      today + 23 * HOUR + 30 * 60_000,
    );
    await checkViewer(
      hub1,
      [BETA],
      "America/Los_Angeles",
      today + 23 * HOUR + 45 * 60_000,
    );

    // Late Hub-opened merge committed AFTER warm reads refreshes keptOpenings.
    await recordHubOpenedMerge(hub1, host, {
      repo: BETA,
      prNumber: 204,
      startedAtMs: today + 10 * HOUR,
      mergedAtMs: today + 12 * HOUR,
      durationMs: 600_000,
      tag: "b204",
    });
    await checkViewer(
      hub1,
      [ALPHA, BETA],
      "UTC",
      today + 23 * HOUR + 50 * 60_000,
    );

    const alice = await browser(hub1);
    const noHealth = await tokens(
      hub1,
      alice,
      "issue",
      issue("no-health-parity", { capabilities: ["work.read"] }),
    );
    expect(
      (
        await ask(
          hub1,
          "feed",
          HEALTH_TOTALS_PATH,
          bearer(noHealth.payload.token),
          frame("health.totals", { days: 14 }),
        )
      ).status,
    ).toBe(403);
  } finally {
    await hub1[Symbol.asyncDispose]();
  }

  // Reopen on the same store (simulating restart/restore) and verify parity.
  await using hub2 = await openHub(scratch, "health-totals-parity", openOpts);
  await checkViewer(
    hub2,
    [ALPHA, BETA],
    "UTC",
    today + 23 * HOUR + 55 * 60_000,
  );
}, 30_000);

test("health.totals yields between slices and refuses immediately when rights or visibility change mid-read", async () => {
  using scratch = enrollmentScratch();
  const today = dayOf(scratch.clock.now());
  await using hub = await openHub(scratch, "health-totals-slices", {
    repositories: [ALPHA, BETA],
  });
  await hub.hub.addPartition(TRACKER);
  await hub.hub.addPartition(repoPartition("github.com", ALPHA.repositoryId));
  await hub.hub.addPartition(repoPartition("github.com", BETA.repositoryId));
  const host = await joinHost(scratch, hub);
  await recordHubOpenedMerge(hub, host, {
    repo: ALPHA,
    prNumber: 301,
    startedAtMs: today + HOUR,
    mergedAtMs: today + 3 * HOUR,
    tag: "s301",
  });
  await recordHubOpenedMerge(hub, host, {
    repo: BETA,
    prNumber: 302,
    startedAtMs: today + HOUR,
    mergedAtMs: today + 8 * HOUR,
    tag: "s302",
  });

  const grant = (
    repos: readonly string[],
    capabilities: readonly ViewerCapability[] = ["work.read", "health.read"],
  ) =>
    hub.admin.allowViewer({
      viewer: ALICE,
      capabilities,
      repositories: repos,
      fleetScope: "all",
      lifetimeMs: 90 * DAY_MS,
      actor: "operator",
    });
  await grant([ALPHA.repoId, BETA.repoId]);
  let alice = await browser(hub);
  const readTotals = () =>
    ask(
      hub,
      "feed",
      HEALTH_TOTALS_PATH,
      { ...alice, [CYCLE_MEDIAN_HEADER]: "1" },
      frame("health.totals", { days: 14 }),
    );

  // 1. Real event-loop yield: another callback runs before health.totals completes.
  const order: string[] = [];
  const pending = readTotals().then((r) => {
    order.push("totals");
    return r;
  });
  setImmediate(() => order.push("other-client"));
  expect((await pending).status).toBe(200);
  expect(order).toEqual(["other-client", "totals"]);

  // 2. Intercept the pause between slice 1 and slice 2 to mutate rights/visibility.
  let onFirstPause: (() => Promise<unknown>) | undefined;
  let [pausesSeen, pausesAfterMutation] = [0, 0];
  const origReadViewer = hub.hub.readViewer;
  hub.hub.readViewer = (at, run, ...rest) =>
    origReadViewer(
      at,
      (storage, turn) => {
        [pausesSeen, pausesAfterMutation] = [0, 0];
        let mutated = false;
        return run(storage, async (force) => {
          await turn(force);
          pausesSeen += 1;
          if (mutated) pausesAfterMutation += 1;
          if (pausesSeen === 1 && onFirstPause) {
            mutated = true;
            await onFirstPause();
          }
        });
      },
      ...rest,
    );

  // 2a. Narrow viewer to ALPHA only (remove BETA) between slice 1 and slice 2.
  onFirstPause = () => grant([ALPHA.repoId]);
  const narrowed = await readTotals();
  expect(narrowed).toMatchObject({
    status: 403,
    payload: { code: "grant-changed" },
  });
  expect(narrowed.payload).not.toHaveProperty("series");
  expect(narrowed.payload).not.toHaveProperty("cycleMedian");
  expect(JSON.stringify(narrowed.payload)).not.toContain(BETA.repoId);
  expect(pausesSeen).toBe(1);
  expect(pausesAfterMutation).toBe(0);

  // Restore full grant and verify normal multi-slice completion.
  onFirstPause = undefined;
  await grant([ALPHA.repoId, BETA.repoId]);
  alice = await browser(hub);
  expect((await readTotals()).status).toBe(200);
  expect(pausesSeen).toBeGreaterThan(5);

  // 2b. Remove health.read capability between slice 1 and slice 2.
  onFirstPause = () => grant([ALPHA.repoId, BETA.repoId], ["work.read"]);
  const noCap = await readTotals();
  expect(noCap).toMatchObject({
    status: 403,
    payload: { code: "grant-changed" },
  });
  expect(noCap.payload).not.toHaveProperty("series");
  expect(pausesAfterMutation).toBe(0);

  onFirstPause = undefined;
  await grant([ALPHA.repoId, BETA.repoId]);
  alice = await browser(hub);

  // 2c. Purge BETA between slice 1 and slice 2.
  onFirstPause = () => hub.hub.purgeMeasurements(BETA);
  const purged = await readTotals();
  expect(purged).toMatchObject({ status: 503, payload: { code: "hub-busy" } });
  expect(purged.payload).not.toHaveProperty("series");
  expect(pausesAfterMutation).toBe(0);

  // 2d. Move a tracked item out of ALPHA between slice 1 and slice 2.
  onFirstPause = undefined;
  const target = JSON.stringify(["1001", "55"]);
  const keep = async (repositoryId: string, observedAtMs: number) =>
    expect(
      await hub.hub.recordTrustedRead({
        captured: hub.hub.captureSourceTarget({ partition: TRACKER, target }),
        sourceUpdatedAtMs: observedAtMs,
        coverage: "complete",
        reads: [
          {
            kind: "tracker",
            verifiedRepositoryId: repositoryId,
            observation: {
              sourceInstanceId: "github.com",
              namespace: "1001",
              itemId: "55",
              observedAtMs,
              state: "open",
              title: "Moved issue",
            },
          },
        ],
      }),
    ).toEqual({ ok: true, changed: true });
  await keep(ALPHA.repositoryId, today + 5 * HOUR);
  onFirstPause = () => keep("99999", today + 5 * HOUR + 1);
  const moved = await readTotals();
  expect(moved).toMatchObject({ status: 503, payload: { code: "hub-busy" } });
  expect(moved.payload).not.toHaveProperty("series");
  expect(pausesAfterMutation).toBe(0);

  // 2e. Revoke viewer completely between slice 1 and slice 2.
  onFirstPause = () =>
    hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
  const revoked = await readTotals();
  expect(revoked).toMatchObject({
    status: 403,
    payload: { code: "outside-scope" },
  });
  expect(revoked.payload).not.toHaveProperty("series");
  expect(pausesAfterMutation).toBe(0);
}, 30_000);
