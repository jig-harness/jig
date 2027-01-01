// Scope: live Relay Inbox in Chromium backed by a real Hub with real items
// across categories, checked at 390 px (phone) and 1280 px (desktop) in light
// and dark themes.
import { strict as assert } from "node:assert";
import { createPrivateKey } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { EnrollmentFailure } from "../../packages/protocol/src/enrollment-failure.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import {
  isEffectEscalateReply,
  isWorkResultReply,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import {
  repoPartition,
  sourceItemOf,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { assignment, branch } from "../design/hub-storage-fixture.ts";
import { hold as adminHold } from "../design/hub-storage-recovery-fixture.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions, routeAsAlice } from "./dashboard-browser-fixture.ts";
import { openLedger, PATCH, push } from "./hub-effects-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import { ALICE, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  ISSUE,
  keepIssue,
  keepPull,
  MINUTE,
  WIDGETS,
} from "./hub-work-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const APPROVAL_ID = "0123456789abcdef01234567";
const HEAD_A = "a".repeat(40);
const BASE_B = "b".repeat(40);
const MERGE_SHA = "c".repeat(40);
const OPEN_POLICY = {
  revision: null,
  requiredChecks: [],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: [],
};
const BASE_READINESS: PullReadinessFacts = {
  headBranch: {
    name: "feat/clean-export",
    repositoryId: WIDGETS.repositoryId,
  },
  points: [],
  policy: OPEN_POLICY,
  checks: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  threadsComplete: true,
  reviewedHead: false,
};

test("Inbox displays real Hub items in priority order at 390 and 1280 px in light and dark themes", async () => {
  using scratch = enrollmentScratch();
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  await using hub = await openHub(scratch, "hub", {
    repositories: [WIDGETS],
    relay: loadRelay(dir, digest),
    dashboardOrigin: ORIGIN,
  });
  expect(
    await hub.hub.addPartition(repoPartition(FORGE, WIDGETS.repositoryId)),
  ).toMatchObject({ ok: true });
  expect(await hub.hub.addPartition(trackerPartition(FORGE))).toMatchObject({
    ok: true,
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read", "fleet.read", "work.operate"],
    fleetScope: "all",
  });

  const host = openHost(scratch, hub);
  const { hostId } = await host.join();
  await host.status();
  const enrollment = host.state.read();
  assert(enrollment);
  const boot = enrollment.incarnation;
  const hubClient = createHubClient(hub.pin, scratch.clock);
  const signer = () => ({
    ...enrollment,
    key: createPrivateKey(enrollment.privateKey),
  });
  const report = (payload: WorkResultRequest["payload"]) =>
    hubClient.signed(
      "/v1/work/result",
      {
        kind: "work.result",
        v: 1,
        id: crypto.randomUUID(),
        payload,
      } as { id: string },
      signer(),
      isWorkResultReply,
    );

  const nowMs = scratch.clock.now();
  const issueEsc = `issue:${FORGE}:1001:21`;
  const issuePub = `issue:${FORGE}:1001:22`;
  const issueExh = `issue:${FORGE}:1001:23`;
  await keepIssue(hub, ISSUE, nowMs - 10 * MINUTE, {
    title: "Parent tracking issue",
    issueKey: "12",
  });
  await keepIssue(hub, issueEsc, nowMs - 5 * MINUTE, {
    title: "Fix auth header",
    issueKey: "21",
  });
  await keepIssue(hub, issuePub, nowMs - 4 * MINUTE, {
    title: "Export weekly report",
    issueKey: "22",
  });
  await keepIssue(hub, issueExh, nowMs - 6 * MINUTE, {
    title: "Retry billing job",
    issueKey: "23",
  });

  const claim = async (workId: string, offerId: string, leaseId: string) => {
    const ref = sourceItemOf(workId);
    assert(ref);
    const inv = hub.hub.nextSourceInvalidation(ref.partition);
    const inputs = inv ? [inv] : [];
    if (inv) {
      await hub.hub.applySourceInvalidation(inv);
      await hub.hub.confirmSourceInvalidation(inv, nowMs);
    }
    await hub.hub.recordWorkOffer({
      hostId,
      boot,
      grantRevision: 1,
      workId,
      offerId,
      target: workId,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: nowMs + 5 * MINUTE,
      targets: [
        {
          ...branch,
          repositoryId: WIDGETS.repositoryId,
          ref: `refs/heads/topic-${offerId}`,
        },
        { ...assignment, itemId: workId },
      ],
      inputs,
    });
    const claimed = await hub.hub.claimWork({
      hostId,
      boot,
      grantRevision: 1,
      nowMs,
      workId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      authorityGeneration: 1,
      id: `claim-${offerId}`,
      offerId,
      leaseId,
      expiresAtMs: nowMs + 10 * MINUTE,
    });
    assert(claimed.ok && claimed.changed);
    return claimed.value;
  };

  // Follow-up handed to a person on PR #24
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    {
      closes: [ISSUE],
      facts: {
        prNumber: 24,
        state: "open",
        headSha: HEAD_A,
        baseSha: BASE_B,
        pullLabels: [],
        title: "Repair cache invalidation",
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "none",
          coverage: "complete",
          events: [],
        },
      },
      readiness: {
        ...BASE_READINESS,
        headBranch: {
          name: "feat/repair-cache",
          repositoryId: WIDGETS.repositoryId,
        },
        earlierLine: {},
      },
    },
  );
  expect(
    await hub.hub.takeOverPull({
      forgeId: FORGE,
      repositoryId: WIDGETS.repositoryId,
      number: 24,
      repo: WIDGETS.repoId,
      baseBranch: "main",
      defaultBranch: "main",
      actor: ALICE,
    }),
  ).toMatchObject({ ok: true, value: { taken: expect.any(Object) } });
  scratch.advance(1000);
  await keepPull(
    hub,
    scratch.clock.now(),
    { coverage: "complete", events: [] },
    {
      facts: {
        prNumber: 24,
        state: "merged",
        headSha: HEAD_A,
        baseSha: BASE_B,
        pullLabels: [],
        title: "Repair cache invalidation",
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "none",
          coverage: "complete",
          events: [],
        },
      },
      readiness: {
        ...BASE_READINESS,
        mergeSha: MERGE_SHA,
        earlierLine: { followupUnproven: true },
      },
    },
  );

  // Merge-ready PR #7 after the observed merge changes main.
  scratch.advance(1);
  await keepPull(
    hub,
    scratch.clock.now(),
    { coverage: "complete", events: [] },
    {
      facts: {
        prNumber: 7,
        headSha: HEAD_A,
        baseSha: MERGE_SHA,
        mergeableState: "clean",
        state: "open",
        isDraft: false,
        pullLabels: [],
        unresolvedThreadCount: 0,
        title: "Ship clean export",
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "none",
          coverage: "complete",
          events: [],
        },
      },
      readiness: BASE_READINESS,
    },
  );

  // Exhausted issue #23
  const exhClaim = await claim(issueExh, "o-exh", "3".repeat(32));
  await report({
    idempotencyKey: "exh-end",
    workId: issueExh,
    attempt: exhClaim.attempt,
    leaseId: "3".repeat(32),
    resultKind: "terminal",
    outcome: "failed",
    evidenceRevision: 1,
    completedAtMs: scratch.clock.now(),
  });

  // Publication waiting for approval on #22
  const pubClaim = await claim(issuePub, "o-pub", "4".repeat(32));
  await report({
    idempotencyKey: "pub-wait",
    workId: issuePub,
    attempt: pubClaim.attempt,
    leaseId: "4".repeat(32),
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: scratch.clock.now(),
    patchDigest: PATCH,
    approvalId: APPROVAL_ID,
  });

  // Escalated push on #21
  const escClaim = await claim(issueEsc, "o-esc", "5".repeat(32));
  await report({
    idempotencyKey: "prop-esc",
    workId: issueEsc,
    attempt: escClaim.attempt,
    leaseId: "5".repeat(32),
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: scratch.clock.now(),
    patchDigest: PATCH,
  });
  using ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (writer) => ({
        ...writer,
        async consume(payload) {
          const admitted = await writer.consume(payload);
          await hubClient.signed(
            "/v1/effect/escalate",
            {
              kind: "effect.escalate",
              v: 1,
              id: crypto.randomUUID(),
              payload: {
                idempotencyKey: "esc-1",
                reservationId: payload.reservationId,
                invocationId: payload.invocationId,
                reason: "ambiguous-network-timeout",
                observedStateSummary: "No reply from destination",
                escalatedAtMs: scratch.clock.now(),
              },
            } as { id: string },
            signer(),
            isEffectEscalateReply,
          );
          return admitted;
        },
      }),
    },
  );
  await ledger.perform(
    {
      workId: issueEsc,
      attempt: escClaim.attempt,
      leaseId: "5".repeat(32),
      grantRevision: 1,
      evidenceRevision: 1,
    },
    {
      effectKind: push.effectKind,
      target: { ...push.target, repo: WIDGETS.repoId, branch: "topic-o-esc" },
    },
    () => {
      throw new EnrollmentFailure("hub-unreachable", "No destination reply");
    },
  );

  const browser = await chromium.launch(launchOptions());
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: "block",
    });
    await routeAsAlice(page, hub);
    const shots = process.env.JIG_INBOX_SCREENSHOTS;
    if (shots) mkdirSync(shots, { recursive: true });

    for (const theme of ["light", "dark"] as const) {
      for (const width of [1280, 390] as const) {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 800,
        });
        await page.goto(`${ORIGIN}/?theme=${theme}#inbox`, {
          waitUntil: "domcontentloaded",
          timeout: 8_000,
        });
        await page.locator(".inbox-row").first().waitFor({ timeout: 8_000 });
        const titles = await page
          .locator(".inbox-row .record-title")
          .allTextContents();
        expect(titles).toEqual([
          "Did the branch push for “Fix auth header” arrive?",
          "Publish “Export weekly report”?",
          "Check the follow-up of “Repair cache invalidation”?",
          "Try “Retry billing job” again?",
          "“Ship clean export” can’t be merged here now",
        ]);
        const listText =
          (await page.locator(".inbox-list").textContent()) ?? "";
        expect(listText).toContain("Waits for you · 4");
        expect(listText).toContain("Pull requests · 1");
        expect(listText).toContain("Not covered yet");
        const inboxTabText =
          (await page.locator('.relay-nav a[href="#inbox"]').textContent()) ??
          "";
        expect(inboxTabText).toContain("5");
        // A repaint between the look-up and the read leaves a node without a
        // style, so the read looks again until one has it.
        const colorOf = async (stage: string) => {
          const read = await page.waitForFunction(
            (name) => {
              const { document, getComputedStyle } = globalThis as unknown as {
                document: { querySelector(selector: string): unknown };
                getComputedStyle(node: unknown): { color: string };
              };
              const node = document.querySelector(
                `.inbox-stage[data-stage="${name}"]`,
              );
              return node ? getComputedStyle(node).color : "";
            },
            stage,
            { timeout: 5_000 },
          );
          return String(await read.jsonValue());
        };
        const stageColors = {
          needsCheck: await colorOf("Needs check"),
          waiting: await colorOf("Waiting"),
          ready: await colorOf("Ready"),
        };
        expect(stageColors.needsCheck).not.toBe("");
        expect(stageColors.waiting).not.toBe("");
        expect(stageColors.ready).not.toBe("");
        expect(stageColors.needsCheck).not.toBe(stageColors.waiting);
        expect(stageColors.ready).not.toBe(stageColors.waiting);
        expect(
          await page
            .locator(".inbox-list")
            .evaluate((node) => node.scrollWidth <= node.clientWidth),
        ).toBe(true);
        if (shots) {
          await page.screenshot({
            path: join(shots, `inbox-${width}-${theme}.png`),
            fullPage: true,
            timeout: 8_000,
          });
        }
        if (width === 390 && theme === "light") {
          await page.locator(".inbox-row .record-title").first().click();
          await page.locator(".detail-back").waitFor({ timeout: 5_000 });
          expect(await page.locator(".detail-back").textContent()).toContain(
            "Inbox",
          );
          if (shots) {
            await page.screenshot({
              path: join(shots, "inbox-390-detail-light.png"),
              fullPage: true,
              timeout: 8_000,
            });
          }
        }
      }
    }
    // Two holds on one piece of work: Work lifts the one that was pressed.
    for (const requestId of ["freeze", "audit"])
      await hub.hub.recordWorkControl({
        ...adminHold(requestId),
        target: issueExh,
      });
    await page.goto(
      `${ORIGIN}/?theme=dark#work/${encodeURIComponent(issueExh)}`,
      {
        waitUntil: "domcontentloaded",
        timeout: 8_000,
      },
    );
    const releases = page.getByRole("button", { name: /^Release an admin/ });
    await releases.nth(1).waitFor({ timeout: 8_000 });
    expect(await releases.count()).toBe(2);
    await releases.first().click();
    if (shots)
      await page.screenshot({
        path: join(shots, "work-release-390-dark.png"),
        timeout: 8_000,
      });
    await page.getByRole("button", { name: "Release it" }).click();
    await page
      .getByRole("button", { name: "Release", exact: true })
      .waitFor({ timeout: 8_000 });
    using db = new Database(hub.config.databasePath, { readonly: true });
    expect(
      db
        .query(
          `SELECT count(*) AS open FROM control_request
             WHERE action='hold' AND disposition IS NULL`,
        )
        .get(),
    ).toEqual({ open: 1 });
    await page.unrouteAll({ behavior: "ignoreErrors" });
  } finally {
    await browser.close();
  }
}, 45_000);
