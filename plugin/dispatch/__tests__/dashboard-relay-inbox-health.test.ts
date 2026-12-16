/**
 * Tests for Relay step 1 durable Inbox fields (questionId, optionVersion,
 * receiver, actor, separate send submission vs station receipt) and Health
 * aggregation (stale-host capacity exclusion + partial coverage, (repo, pr)
 * merge deduplication, pooled raw cycle-time medians, owner visibility).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../shared/outcome.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { type Dashboard, serveDashboard } from "../dashboard.ts";
import { actLogPath, readActs } from "../lib/dashboard-act-log.ts";
import type { ActRunner } from "../lib/dashboard-act-send.ts";
import type {
  AnswerSubmissionState,
  DashboardHealthSummary,
  HealthDailyBucket,
  HostHealthCapacity,
  HostHealthResources,
  HostHealthSummary,
  InboxActorMetadata,
  InboxDecisionMetadata,
  InboxReceiptStatus,
  InboxReceiver,
  InboxSubmissionStatus,
  LineDecision,
  LineSnapshot,
  LineSummaryCounts,
  StationReceiptState,
} from "../lib/dashboard-contract.ts";
import {
  aggregateHealthSummary,
  pooledMedian,
} from "../lib/dashboard-health.ts";
import {
  buildInboxMetadata,
  durableQuestionId,
  optionVersionOf,
  withNeedInboxMetadata,
} from "../lib/dashboard-inbox.ts";
import type { EndedRow } from "../lib/log.ts";
import { readLine, writeLine } from "../lib/line-store.ts";
import { closeStateDb } from "../lib/state.ts";
import { buildLine } from "../lib/line.ts";
import { input as lineInput, report as emptyReport } from "./line-fixtures.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe("Relay step 1: durable Inbox metadata & confirmation/send round-trip", () => {
  test("derives durable questionId, optionVersion, receiver, actor, evidence, and separate submission vs receipt states", () => {
    const decisionA: LineDecision = {
      key: "auth-clear",
      kind: "finding",
      digest: "a1b2c3d4e5f6",
      parkedAt: "2026-12-10T10:00:00.000Z",
      lines: [
        "## Question",
        "Should shared devices clear saved team selection at sign-out?",
        "## Evidence",
        "The shared-device test switches users in one browser.",
      ],
      question: "Should shared devices clear saved team selection at sign-out?",
      recommendation: "Clear at sign-out: prevents leaking another team name.",
      decisionClass: "product",
      options: [
        {
          id: "clear",
          name: "Clear at sign-out",
          changes: "Ask each person to choose their team when signing in.",
          costs: "One extra click on sign-in.",
          recommended: true,
          number: 1,
        },
        {
          id: "remember",
          name: "Remember on this device",
          changes: "Keep saved team across sessions.",
          costs: "Reveals previous team name on shared devices.",
          recommended: false,
          number: 2,
        },
      ],
      answers: [
        {
          author: "alice",
          at: "2026-12-10T11:32:00.000Z",
          url: "https://github.com/acme/core/pull/46#issuecomment-99",
          choice: {
            option: "Clear at sign-out",
            recommended: true,
            form: "approve",
          },
        },
      ],
    };

    const qid = durableQuestionId({
      repo: "acme/core",
      target: "PR #46",
      key: decisionA.key,
      digest: "a1b2c3d4e5f6",
      parkedAt: "2026-12-10T10:00:00.000Z",
    });
    const optVer = optionVersionOf(decisionA);
    const meta: InboxDecisionMetadata = buildInboxMetadata(decisionA, {
      repo: "acme/core",
      target: "PR #46",
      pr: 46,
      reason: "parked on decision",
      host: "host-elm",
      hostName: "Elm",
    });

    expect(meta.questionId).toBe(qid);
    expect(meta.optionVersion).toBe(optVer);
    expect(meta.receiver).toEqual({
      station: "park",
      address: "drive@acme/core#46",
      host: "host-elm",
      hostName: "Elm",
    });
    expect(meta.actor).toEqual({ viewerLogin: null, forgeLogin: "alice" });
    expect(meta.evidence).toEqual([
      "The shared-device test switches users in one browser.",
    ]);
    // Answer has been submitted, but station has NOT acted yet -> separate states!
    const subState: AnswerSubmissionState = meta.submission.state;
    const recState: StationReceiptState = meta.receipt.state;
    expect(subState).toBe("submitted");
    expect(recState).toBe("awaiting-receipt");

    // Changing an option changes optionVersion deterministically.
    const changed = optionVersionOf({
      ...decisionA,
      options: [
        ...(decisionA.options ?? []),
        {
          id: "prompt",
          name: "Prompt each time",
          changes: "Always prompt.",
          costs: null,
          recommended: false,
          number: 3,
        },
      ],
    });
    expect(changed).not.toBe(optVer);

    // Once station acts on the decision, receipt state transitions to `acted`.
    const actedMeta = buildInboxMetadata(
      {
        ...decisionA,
        acted: {
          answer: "https://github.com/acme/core/pull/46#issuecomment-99",
          option: "Clear at sign-out",
          author: "alice",
          outcome: "done",
          detail: "Elm resumed review",
        },
      },
      {
        repo: "acme/core",
        target: "PR #46",
        pr: 46,
        reason: "parked on decision",
        host: "host-elm",
        hostName: "Elm",
      },
    );
    expect(actedMeta.submission.state).toBe("submitted");
    expect(actedMeta.receipt.state).toBe("acted");
    expect(actedMeta.receipt.outcome).toBe("done");

    // Round-trips through buildLine + writeLine + readLine.
    const root = scratch("jig-inbox-line-");
    const built = buildLine(
      lineInput({
        reports: [
          emptyReport({
            slug: "acme/core",
            path: "/srv/core",
            actions: [
              {
                stage: "notify",
                cause: "parked",
                target: "PR #46",
                record: "forge",
                reason: "parked on decision",
                evidence: {},
              },
            ],
          }),
        ],
        inputs: new Map([
          [
            "/srv/core",
            {
              drives: [
                {
                  number: 46,
                  url: "https://github.com/acme/core/pull/46",
                  title: "Clear shared device team",
                  head: "abc1234",
                  class: "parked",
                  why: "parked",
                  evidence: {},
                  waiting: [
                    {
                      key: "auth-clear",
                      kind: "finding",
                      digest: "a1b2c3d4e5f6",
                      parkedAt: "2026-12-10T10:00:00.000Z",
                      lines: decisionA.lines,
                    },
                  ],
                },
              ],
              known: [],
              sessions: { ok: true, source: "test", workspaces: [] },
            },
          ],
        ]),
      }),
    );
    const firstNeed = built.needs[0];
    expect(firstNeed).toBeDefined();
    if (firstNeed === undefined) return;
    const enrichedNeed = withNeedInboxMetadata(firstNeed);
    expect(enrichedNeed.decisions[0]?.inbox?.questionId).toBe(qid);
    writeLine(built, "{}", root);
    const reloaded = readLine(root);
    expect(reloaded.ok).toBe(true);
    if (!reloaded.ok) return;
    expect(reloaded.value?.needs[0]?.decisions[0]?.inbox?.questionId).toBe(qid);
    const summary: LineSummaryCounts | undefined = reloaded.value?.summary;
    expect(summary?.openDecisions).toBe(1);
  });

  test("round-trips durable questionId, optionVersion, receiver, actor, and separate send/receipt states through /act/plan and /act/send", async () => {
    const dir = scratch("jig-inbox-act-");
    const socket = join(dir, "d.sock");
    const root = join(dir, "state");
    const now = currentMs();
    const FRONT = "https://host.example.ts.net:8443/";
    const ORIGIN = "https://host.example.ts.net:8443";
    const ADDRESS = "drive@acme/core#46";
    const PLAN = [
      `jig send ${ADDRESS} answer (dry run)`,
      "  repository acme/core",
      "  writes as  octocat, the login the forge client here is signed in as",
      "  undo       answer again",
      "dry run: nothing was written.",
    ].join("\n");

    const runner: ActRunner = async (argv) => {
      const dryRun = argv.includes("--dry-run");
      return ok({
        exit: 0,
        stdout: dryRun
          ? PLAN
          : `${PLAN.replace(" (dry run)", "").replace("\ndry run: nothing was written.", "")}\n  sent       https://github.com/acme/core/pull/46#issuecomment-501`,
        stderr: "",
      });
    };

    const currentLine: LineSnapshot = {
      version: 1,
      runId: "run-act",
      startedAt: "2026-12-10T11:55:00.000Z",
      finishedAt: "2026-12-10T11:59:55.000Z",
      exitStatus: 0,
      apply: true,
      applyWithheld: null,
      intervalMs: 120_000,
      longestTickMs: 1000,
      plugin: "0.429.0",
      timeZone: "UTC",
      accounts: [],
      lastAccount: null,
      sessions: [],
      needs: [
        {
          cause: "parked",
          stage: "rearm",
          repo: "acme/core",
          target: "PR #46",
          pr: 46,
          item: null,
          url: null,
          title: "Clear shared device team",
          since: "2026-12-10T11:50:00.000Z",
          reason: "parked on decision",
          decisions: [
            {
              key: "auth-clear",
              kind: "finding",
              digest: "a1b2c3d4e5f6",
              parkedAt: "2026-12-10T10:00:00.000Z",
              lines: [],
              question: null,
              recommendation: null,
              decisionClass: null,
              options: [],
              inbox: {
                questionId: "q_0123456789abcdef",
                optionVersion: "opt_fedcba9876543210",
                receiver: { station: "drive", address: ADDRESS },
                evidence: [],
                submission: { state: "not-sent", at: null },
                receipt: { state: "awaiting-receipt", at: null },
              },
            },
            {
              key: "second-decision",
              kind: "finding",
              digest: "b2c3d4e5f6a7",
              parkedAt: "2026-12-10T10:05:00.000Z",
              lines: [],
              question: null,
              recommendation: null,
              decisionClass: null,
              options: [],
              inbox: {
                questionId: "q_2222222222222222",
                optionVersion: "opt_2222222222222222",
                receiver: { station: "drive", address: ADDRESS },
                evidence: [],
                submission: { state: "not-sent", at: null },
                receipt: { state: "awaiting-receipt", at: null },
              },
            },
          ],
          notified: null,
          workspaces: [],
        },
        {
          cause: "followup-failed",
          stage: "followup",
          repo: "acme/core",
          target: "PR #46",
          pr: 46,
          item: null,
          url: null,
          title: "Follow-up decision",
          since: "2026-12-10T11:50:00.000Z",
          reason: "followup failed",
          decisions: [
            {
              key: "auth-clear",
              kind: "finding",
              digest: "c3d4e5f6a7b8",
              parkedAt: "2026-12-10T10:10:00.000Z",
              lines: [],
              question: null,
              recommendation: null,
              decisionClass: null,
              options: [],
              answer: {
                station: "followup",
                address: "followup@acme/core#46",
                on: "pull-request",
                framedBy: "session",
              },
              inbox: {
                questionId: "q_3333333333333333",
                optionVersion: "opt_3333333333333333",
                receiver: {
                  station: "followup",
                  address: "followup@acme/core#46",
                },
                evidence: [],
                submission: { state: "not-sent", at: null },
                receipt: { state: "awaiting-receipt", at: null },
              },
            },
          ],
          notified: null,
          workspaces: [],
        },
      ],
      queue: [],
      repos: [
        {
          slug: "acme/core",
          path: "/srv/core",
          stages: ["drive"],
          refused: null,
          failedReads: [],
          notes: [],
        },
      ],
    };
    writeLine(currentLine, "{}", root);
    const dash: Dashboard = serveDashboard({
      listen: { host: "127.0.0.1", port: null },
      port: 0,
      root,
      token: "tok",
      socket,
      now: () => now,
      acts: { logins: ["alice@example.com"], front: FRONT, run: runner },
    });
    cleanups.push(() => dash.stop());

    const hdrs = {
      origin: ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "tailscale-user-login": "alice@example.com",
      "tailscale-app-capabilities": JSON.stringify({
        "jig-harness.dev/cap/dashboard": [{ acts: true }],
      }),
      "x-forwarded-for": "100.64.0.9",
    };

    const receiver: InboxReceiver = {
      station: "drive",
      address: ADDRESS,
      host: "host-elm",
      hostName: "Elm",
    };

    // A confirmation for one decision cannot send arguments for another
    // decision on the same PR, nor an answer on another station.
    const crossed = await fetch("http://dashboard/act/plan", {
      unix: socket,
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        address: ADDRESS,
        verb: "answer",
        args: ["second-decision", "--approve"],
        questionId: "q_0123456789abcdef",
        optionVersion: "opt_fedcba9876543210",
        receiver,
      }),
    } as RequestInit);
    expect(crossed.status).toBe(403);
    expect(
      ((await crossed.json()) as { failure: { code: string } }).failure.code,
    ).toBe("question-refused");
    const wrongStation = await fetch("http://dashboard/act/plan", {
      unix: socket,
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        address: ADDRESS,
        verb: "answer",
        args: ["auth-clear", "--approve"],
        questionId: "q_3333333333333333",
        optionVersion: "opt_3333333333333333",
        receiver,
      }),
    } as RequestInit);
    expect(wrongStation.status).toBe(403);
    expect(
      ((await wrongStation.json()) as { failure: { code: string } }).failure
        .code,
    ).toBe("question-refused");

    const planRes = await fetch("http://dashboard/act/plan", {
      unix: socket,
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        address: ADDRESS,
        verb: "answer",
        args: ["auth-clear", "--approve"],
        questionId: "q_0123456789abcdef",
        optionVersion: "opt_fedcba9876543210",
        receiver,
      }),
    } as RequestInit);
    expect(planRes.status).toBe(200);
    const planJson = (await planRes.json()) as {
      ok: true;
      value: {
        digest: string;
        nonce: string;
        questionId: string;
        optionVersion: string;
        receiver: InboxReceiver;
        actor: InboxActorMetadata;
        submission: InboxSubmissionStatus;
        receipt: InboxReceiptStatus;
      };
    };
    expect(planJson.value.questionId).toBe("q_0123456789abcdef");
    expect(planJson.value.optionVersion).toBe("opt_fedcba9876543210");
    expect(planJson.value.receiver).toEqual(receiver);
    expect(planJson.value.actor).toEqual({
      viewerLogin: "alice@example.com",
      forgeLogin: "octocat",
      device: "100.64.0.9",
    });
    expect(planJson.value.submission.state).toBe("pending");
    expect(planJson.value.receipt.state).toBe("awaiting-receipt");

    // Stale optionVersion must be refused (403) before executing send!
    const badSend = await fetch("http://dashboard/act/send", {
      unix: socket,
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        nonce: planJson.value.nonce,
        digest: planJson.value.digest,
        questionId: "q_0123456789abcdef",
        optionVersion: "opt_stale_version",
      }),
    } as RequestInit);
    expect(badSend.status).toBe(403);
    const badBody = (await badSend.json()) as { failure: { code: string } };
    expect(badBody.failure.code).toBe("option-version-refused");

    // Re-plan and send with matching questionId + optionVersion.
    const plan2 = (await (
      await fetch("http://dashboard/act/plan", {
        unix: socket,
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          address: ADDRESS,
          verb: "answer",
          args: ["auth-clear", "--approve"],
          questionId: "q_0123456789abcdef",
          optionVersion: "opt_fedcba9876543210",
          receiver,
        }),
      } as RequestInit)
    ).json()) as typeof planJson;

    const sendRes = await fetch("http://dashboard/act/send", {
      unix: socket,
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        nonce: plan2.value.nonce,
        digest: plan2.value.digest,
        questionId: "q_0123456789abcdef",
        optionVersion: "opt_fedcba9876543210",
      }),
    } as RequestInit);
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as {
      ok: true;
      value: {
        exit: number;
        questionId: string;
        optionVersion: string;
        receiver: InboxReceiver;
        actor: InboxActorMetadata;
        submission: InboxSubmissionStatus;
        receipt: InboxReceiptStatus;
      };
    };
    expect(sendJson.value.exit).toBe(0);
    expect(sendJson.value.questionId).toBe("q_0123456789abcdef");
    expect(sendJson.value.optionVersion).toBe("opt_fedcba9876543210");
    expect(sendJson.value.receiver).toEqual(receiver);
    expect(sendJson.value.actor.viewerLogin).toBe("alice@example.com");
    expect(sendJson.value.actor.forgeLogin).toBe("octocat");
    // Send submission and station receipt stay strictly separate!
    expect(sendJson.value.submission.state).toBe("submitted");
    expect(sendJson.value.submission.reference).toBe(
      "https://github.com/acme/core/pull/46#issuecomment-501",
    );
    expect(sendJson.value.receipt.state).toBe("awaiting-receipt");

    const logged = readActs(actLogPath(root));
    expect(logged.ok).toBe(true);
    if (!logged.ok) return;
    const finalLine = logged.value.acts.at(-1);
    expect(finalLine?.questionId).toBe("q_0123456789abcdef");
    expect(finalLine?.optionVersion).toBe("opt_fedcba9876543210");
    expect(finalLine?.submissionState).toBe("submitted");
    expect(finalLine?.receiptState).toBe("awaiting-receipt");
  });
});

describe("Relay step 1: Health aggregation rules", () => {
  const NOW = parseMs("2026-12-10T12:00:00.000Z");

  function mergedRow(
    repo: string,
    pr: number,
    at: string,
    durationMs: number,
    host?: string,
  ): EndedRow {
    return {
      kind: "ended",
      key: `${repo}#${pr}:${host ?? "h"}:${at}`,
      at,
      repo,
      stage: "rearm",
      target: `PR #${pr}`,
      record: `rec-${pr}`,
      account: "acct-1",
      model: "sonnet",
      durationMs,
      rounds: 2,
      class: "merged",
      reason: "merged",
      ...(host === undefined ? {} : { host }),
    };
  }

  test("excludes stale host capacity with partialCoverage, deduplicates merges by (repo, pr), and pools raw cycle-time samples", () => {
    const cedarCap: HostHealthCapacity = {
      busySlots: 4,
      totalSlots: 6,
      occupancy: 0.67,
    };
    const cedarRes: HostHealthResources = {
      loadFactor: 0.65,
      binds: "processors",
    };

    // Asymmetric host samples to prove pooled median != median of medians:
    // Host Cedar merges: [100, 100, 100, 100, 100] (host median = 100)
    // Host Elm merge:    [1000]                     (host median = 1000)
    // Median of host medians would be (100 + 1000) / 2 = 550 (WRONG!)
    // Pooled raw samples [100, 100, 100, 100, 100, 1000] -> exact median = 100 (RIGHT!)
    // Plus a DUPLICATE report of (acme/core, PR #1) with mixed case -> must be counted ONCE!
    const outcomes: EndedRow[] = [
      mergedRow("acme/core", 1, "2026-12-10T08:00:00.000Z", 100, "cedar"),
      mergedRow("Acme/Core", 1, "2026-12-10T08:01:00.000Z", 9999, "elm"), // duplicate!
      mergedRow("acme/core", 2, "2026-12-10T08:10:00.000Z", 100, "cedar"),
      mergedRow("acme/core", 3, "2026-12-10T08:20:00.000Z", 100, "cedar"),
      mergedRow("acme/core", 4, "2026-12-10T08:30:00.000Z", 100, "cedar"),
      mergedRow("acme/core", 5, "2026-12-10T08:40:00.000Z", 100, "cedar"),
      mergedRow("acme/studio", 6, "2026-12-10T09:00:00.000Z", 1000, "elm"),
    ];

    const summary: DashboardHealthSummary = aggregateHealthSummary({
      nowMs: NOW,
      windowDays: 7,
      fleetResourcesVisible: true,
      hosts: [
        {
          host: "h-cedar",
          name: "Cedar",
          health: "green",
          lastReportAt: "2026-12-10T11:59:46.000Z",
          repositories: ["acme/core"],
          capacity: cedarCap,
          resources: cedarRes,
        },
        {
          host: "h-elm",
          name: "Elm",
          health: "green",
          lastReportAt: "2026-12-10T11:59:52.000Z",
          repositories: ["acme/studio"],
          capacity: { busySlots: 2, totalSlots: 4, occupancy: 0.5 },
        },
        {
          host: "h-pine",
          name: "Pine",
          health: "stale",
          lastReportAt: "2026-12-10T11:28:00.000Z",
          repositories: ["acme/core"],
          // Stale host has capacity reported, MUST be excluded from combined totals!
          capacity: { busySlots: 5, totalSlots: 8, occupancy: 0.63 },
        },
      ],
      outcomes,
      merges: [
        {
          repo: "acme/core",
          pr: 1,
          mergedAt: "2026-12-10T08:00:00.000Z",
          cycleTimeMs: 100,
        },
        {
          repo: "acme/core",
          pr: 2,
          mergedAt: "2026-12-10T08:10:00.000Z",
          cycleTimeMs: 100,
        },
        {
          repo: "acme/core",
          pr: 3,
          mergedAt: "2026-12-10T08:20:00.000Z",
          cycleTimeMs: 100,
        },
        {
          repo: "acme/core",
          pr: 4,
          mergedAt: "2026-12-10T08:30:00.000Z",
          cycleTimeMs: 100,
        },
        {
          repo: "acme/core",
          pr: 5,
          mergedAt: "2026-12-10T08:40:00.000Z",
          cycleTimeMs: 100,
        },
        {
          repo: "acme/studio",
          pr: 6,
          mergedAt: "2026-12-10T09:00:00.000Z",
          cycleTimeMs: 1000,
        },
      ],
    });

    // Combined capacity sums ONLY fresh hosts Cedar (4/6) + Elm (2/4) = 6/10, excluding stale Pine!
    expect(summary.capacity).toEqual({
      busySlots: 6,
      totalSlots: 10,
      occupancy: 0.6,
      includedHosts: ["h-cedar", "h-elm"],
      excludedStaleHosts: ["h-pine"],
      partialCoverage: true,
    });
    const pine: HostHealthSummary | undefined = summary.hosts.find(
      (h) => h.host === "h-pine",
    );
    expect(pine?.includedInCapacity).toBe(false);
    expect(pine?.capacity).toBeUndefined();

    // Deduplicated merges = 6 (NOT 7), pooled median = 100 (NOT 550).
    expect(summary.merges.total).toBe(6);
    expect(summary.merges.cycleSampleCount).toBe(6);
    expect(summary.merges.medianCycleMs).toBe(100);
    expect(pooledMedian([100, 100, 100, 100, 100, 1000])).toBe(100);

    const todayBucket: HealthDailyBucket | undefined = summary.series.at(-1);
    expect(todayBucket?.day).toBe("2026-12-10");
    expect(todayBucket?.merges).toBe(6);
    expect(todayBucket?.medianCycleMs).toBe(100);
  });

  test("omits machine and fleet resource details when fleetResourcesVisible is false", () => {
    const scoped = aggregateHealthSummary({
      nowMs: NOW,
      windowDays: 7,
      fleetResourcesVisible: false,
      hosts: [
        {
          host: "h-cedar",
          name: "Cedar",
          health: "green",
          lastReportAt: "2026-12-10T11:59:50.000Z",
          repositories: ["acme/core"],
          capacity: { busySlots: 4, totalSlots: 6, occupancy: 0.67 },
          resources: { loadFactor: 0.72, binds: "memory" },
        },
      ],
      outcomes: [],
    });

    expect(scoped.fleetResourcesVisible).toBe(false);
    expect(scoped.capacity).toBeNull();
    expect(scoped.hosts[0]?.capacity).toBeUndefined();
    expect(scoped.hosts[0]?.resources).toBeUndefined();
  });
});
