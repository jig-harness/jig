// Scope: live Relay Inbox in Chromium backed by a real Hub with real items
// across categories, checked at 390 px (phone) and 1280 px (desktop) in light
// and dark themes.
import { strict as assert } from "node:assert";
import { createPrivateKey } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { chromium, type Page } from "playwright-core";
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
import type {
  ViewerInboxItem,
  ViewerRowUpdate,
} from "../../packages/protocol/src/contract/entry.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions, routeAsAlice } from "./dashboard-browser-fixture.ts";
import { change, inboxPages, NOW } from "./dashboard-inbox-page.ts";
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
    forgeLogin: "alice-github",
    capabilities: [
      "work.read",
      "health.read",
      "fleet.read",
      "work.operate",
      "work.merge",
    ],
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
          "Merge “Ship clean export”?",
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

const pullTitle = (prNumber: number) =>
  `Rename the settings page and all that links to it, part ${prNumber}`;

const pull = (
  prNumber: number,
  over: Partial<ViewerRowUpdate> = {},
): ViewerRowUpdate => ({
  workId: `pull:github.com:1001:${prNumber}`,
  repoId: WIDGETS.repoId,
  hostId: null,
  prNumber,
  title: pullTitle(prNumber),
  state: "ready-to-merge",
  evidenceRevision: 9,
  updatedAtMs: NOW,
  checking: false,
  mergeReadiness: "ready",
  readinessExpiresAtMs: NOW + 600_000,
  additions: prNumber * 10,
  deletions: 4,
  mergeCommand: "merge command",
  mergeTarget: {
    forgeId: "forge",
    repoId: WIDGETS.repoId,
    pullId: `pull${prNumber}`,
    prNumber,
    headSha: HEAD_A,
    baseSha: BASE_B,
    baseRef: "main",
    evidenceRevision: 9,
  },
  ...over,
});
const waits = { state: "blocked", mergeReadiness: "blocked" } as const;
const readyItems = (rows: readonly ViewerRowUpdate[]) =>
  rows
    .filter(({ mergeReadiness }) => mergeReadiness === "ready")
    .map(
      ({ workId, repoId, prNumber, title }): ViewerInboxItem => ({
        inboxId: `merge-ready:${workId}`,
        occurrenceId: `merge-ready:${workId}`,
        workId,
        repoId,
        category: "merge-ready",
        summary: `Ready to merge: PR #${prNumber} · ${title}`,
        createdAtMs: NOW - 60_000,
      }),
    );

for (const width of [360, 390, 1280]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`Merges holds its pull requests still at ${width}px in ${colorScheme}`, async () => {
      using scratch = enrollmentScratch();
      const phone = width < 500;
      const browser = await chromium.launch(launchOptions());
      try {
        const pages = await inboxPages(browser, scratch.directory);
        const rows = [pull(9), pull(8), pull(7), pull(6)];
        const shown = { items: readyItems(rows), rows, logins: ["octo"] };
        const page = await pages.open("#inbox", shown, {
          viewport: { width, height: 844 },
          isMobile: phone,
          hasTouch: phone,
          colorScheme,
        });
        const placesOf = (selector: string) =>
          page.locator(selector).evaluateAll((nodes) =>
            nodes.map((node) => {
              const { x, y, width, height } = node.getBoundingClientRect();
              return [x, y, width, height].map(Math.round);
            }),
          );
        const tabs = await placesOf(".inbox-tabs a");
        expect(await page.locator(".inbox-row").count()).toBe(3);
        await page.getByRole("link", { name: "See all 4 in Merges" }).click();
        const titles = page.locator(".inbox-merges .record-title");
        await titles.nth(3).waitFor({ timeout: 5_000 });
        expect(new URL(page.url()).hash).toBe("#inbox?tab=merges");
        // The tabs stay under the finger, and no row is wider than the page.
        expect(await placesOf(".inbox-tabs a")).toEqual(tabs);
        const outside = await page
          .locator(".inbox-list")
          .evaluate((node) => node.scrollWidth - node.clientWidth);
        expect(outside).toBeLessThanOrEqual(0);
        const first = await titles.allTextContents();
        await titles.first().focus();
        const before = await placesOf(".inbox-merges .work-row");
        // One stops being ready, a review is asked, and an urgent change arrives.
        const next = [
          pull(9),
          pull(8, { ...waits, evidenceRevision: 10 }),
          pull(7),
          pull(6),
          pull(5, { ...waits, requestedReviewers: ["octo"] }),
          pull(4, waits),
          pull(10, { priority: 1, title: "An urgent change" }),
        ];
        await change(page, {
          items: readyItems(next),
          rows: next,
          logins: ["octo"],
        });
        await titles.nth(5).waitFor({ timeout: 5_000 });
        const after = await placesOf(".inbox-merges .work-row");
        expect(after.slice(0, 4)).toEqual(before);
        expect((await titles.allTextContents()).slice(0, 4)).toEqual(first);
        expect(await placesOf(".inbox-tabs a")).toEqual(tabs);
        expect(
          await page
            .locator(".inbox-merges .record-title:focus")
            .allTextContents(),
        ).toEqual(first.slice(0, 1));
        const arrivals = page.getByRole("list", { name: "New on this page" });
        expect(
          await arrivals
            .getByRole("link", { name: "An urgent change" })
            .count(),
        ).toBe(1);
        await page
          .getByRole("button", { name: "Apply suggested order" })
          .click();
        expect(await titles.first().textContent()).toBe("An urgent change");
        expect(await arrivals.count()).toBe(0);
        // It opens under its tab, and the way back leads there.
        const opened = page.locator(".merge-pane h2").first();
        await titles.filter({ hasText: /part 7$/ }).click();
        await opened.filter({ hasText: "part 7" }).waitFor({ timeout: 5_000 });
        await page
          .getByRole("button", { name: "Merge", exact: true })
          .waitFor({ timeout: 5_000 });
        expect(new URL(page.url()).hash).toBe(
          `#inbox/${encodeURIComponent(pull(7).workId)}?tab=merges`,
        );
        if (phone) {
          await page.getByRole("link", { name: "← Merges" }).click();
          await titles.first().waitFor({ timeout: 5_000 });
          expect(new URL(page.url()).hash).toBe("#inbox?tab=merges");
        }
      } finally {
        await browser.close();
      }
    }, 30_000);
  }
}

/** Notes where the page stands in every frame, as laid out and as painted. */
const watchPlaces = (page: Page, title: string) =>
  page.evaluate((title) => {
    const view = globalThis as unknown as Window & { places: string[] };
    const { document } = view;
    const places = new Set<string>();
    const look = () => {
      const row = [...document.querySelectorAll(".record-title")].find(
        ({ textContent }) => textContent === title,
      );
      places.add(
        JSON.stringify({
          scrollY: Math.round(view.scrollY),
          row: row && Math.round(row.getBoundingClientRect().y),
          focused: !!row && document.activeElement === row,
        }),
      );
      view.places = [...places];
    };
    const frame = () => {
      look();
      setTimeout(look);
      view.requestAnimationFrame(frame);
    };
    frame();
  }, title);
const placesSeen = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { places: string[] }).places);

const question = (index: number): ViewerInboxItem => ({
  inboxId: `question:${index}`,
  occurrenceId: `question:${index}`,
  workId: `issue:github.com:1001:${index}`,
  repoId: WIDGETS.repoId,
  category: "needs-decision",
  summary: `An agent asks a question: #${index}`,
  createdAtMs: NOW - 3_600_000 + index,
});
for (const width of [390, 1280]) {
  for (const [name, hash] of [
    ["All", "#inbox"],
    ["Decisions", "#inbox?tab=decisions"],
    ["Merges", "#inbox?tab=merges"],
  ] as const) {
    test(`an update leaves the scrolled page and the focused row of ${name} in place at ${width}px`, async () => {
      using scratch = enrollmentScratch();
      const phone = width < 500;
      const browser = await chromium.launch(launchOptions());
      try {
        const pages = await inboxPages(browser, scratch.directory);
        const pulls = [pull(1), pull(2), pull(3), pull(4)];
        const questions = [question(21), question(22), question(23)];
        const of = (
          rows: readonly ViewerRowUpdate[],
          asked: readonly ViewerInboxItem[],
          now = NOW,
        ) => ({
          items: [...(name === "Merges" ? [] : asked), ...readyItems(rows)],
          rows,
          logins: ["octo"],
          now,
        });
        const page = await pages.open(hash, of(pulls, questions), {
          viewport: { width, height: 480 },
          isMobile: phone,
          hasTouch: phone,
        });
        const titles = page.locator(
          name === "Merges"
            ? ".inbox-merges .record-title"
            : ".inbox-row .record-title",
        );
        const row = titles.last();
        await row.waitFor({ timeout: 5_000 });
        const title = await row.textContent();
        assert(title);
        if (phone) {
          await row.tap();
          await page.getByRole("link", { name: /^← / }).tap();
          await row.waitFor({ timeout: 5_000 });
        } else await row.focus();
        await page.mouse.move(width / 3, 240);
        await page.mouse.wheel(0, 5_000);
        await page.waitForFunction(() => {
          const { scrollY, innerHeight, document } =
            globalThis as unknown as Window;
          const { scrollHeight } = document.documentElement;
          return scrollY > 100 && scrollY + innerHeight >= scrollHeight - 1;
        });
        await watchPlaces(page, title);
        const start = await placesSeen(page);
        expect(start).toEqual([expect.stringContaining('"focused":true')]);

        // The new titles are as long as the old ones, so no row changes height.
        const renamed = pulls.map((row) =>
          row.prNumber === 2
            ? pull(2, { title: pullTitle(2).replace("settings", "accounts") })
            : row,
        );
        const reworded = questions.map((item) =>
          item.workId.endsWith(":21")
            ? { ...item, summary: "An agent asks a question: #31" }
            : item,
        );
        const arrived = [...renamed, pull(5)];
        const asked =
          name === "Decisions" ? [...reworded, question(24)] : reworded;
        for (const next of [
          of(renamed, reworded),
          of(arrived, asked),
          of(arrived, asked, NOW + 61_000),
        ]) {
          await change(page, next);
          await page.waitForTimeout(150);
        }
        expect(await placesSeen(page)).toEqual(start);
      } finally {
        await browser.close();
      }
    }, 30_000);
  }
}

test("Merges shows a named review when the first Work page belongs to others", async () => {
  using scratch = enrollmentScratch();
  const browser = await chromium.launch(launchOptions());
  try {
    const pages = await inboxPages(browser, scratch.directory);
    const others = Array.from({ length: 200 }, (_, i) => pull(i + 1));
    const review = pull(201, {
      title: "Review this change",
      requestedReviewers: ["Octo"],
    });
    const page = await pages.open(
      "#inbox?tab=merges",
      {
        items: readyItems(others),
        rows: [...others, review],
        capabilities: ["work.read"],
        logins: ["octo"],
        pageLimit: 200,
      },
      { viewport: { width: 360, height: 844 }, isMobile: true, hasTouch: true },
    );
    const results = page.locator(".inbox-merges .results-panel");
    const next = page.getByRole("button", { name: "Next", exact: true });
    await next.waitFor({ timeout: 5_000 });
    expect(
      await results
        .getByRole("link", { name: "Review this change", exact: true })
        .count(),
    ).toBe(1);
    expect(await page.locator(".pagination").textContent()).toContain(
      "Page 1 · 1 shown",
    );
    expect(
      await results
        .getByText("No pull request waits for you.", { exact: true })
        .count(),
    ).toBe(0);
    expect(await page.locator(".inbox-tabs a").last().textContent()).toContain(
      "1",
    );
    const previous = page.getByRole("button", {
      name: "Previous",
      exact: true,
    });
    const shown = (index: number, count: number) =>
      page
        .locator(".inbox-merges .pagination")
        .getByText(`Page ${index} · ${count} shown`, { exact: true })
        .waitFor({ timeout: 5_000 });
    await next.click();
    await shown(2, 0);
    await page.getByRole("link", { name: "All 1 item waiting" }).click();
    await page.goBack();
    // Previous is enabled when the refreshed second page has settled.
    await previous.and(page.locator(":enabled")).waitFor({ timeout: 5_000 });
    expect(await results.locator(".record-title").count()).toBe(0);
    await shown(2, 0);
    await previous.click();
    await shown(1, 1);
    expect(await results.locator(".record-title").allTextContents()).toEqual([
      "Review this change",
    ]);
    await next.click();
    await shown(2, 0);
    await page.getByRole("link", { name: "Tasks", exact: true }).click();
    await page
      .getByRole("link", { name: "Merges 1 pull request waiting" })
      .click();
    await previous.and(page.locator(":enabled")).waitFor({ timeout: 5_000 });
    expect(await results.locator(".record-title").count()).toBe(0);
    await shown(2, 0);
    await page.goto(
      new URL(
        `#inbox/${encodeURIComponent(review.workId)}?tab=merges`,
        page.url(),
      ).href,
    );
    await page.getByRole("link", { name: "← Merges", exact: true }).click();
    await shown(2, 0);
    await previous.click();
    await shown(1, 1);
    expect(await results.locator(".record-title").allTextContents()).toEqual([
      "Review this change",
    ]);
  } finally {
    await browser.close();
  }
}, 30_000);

test("Next starts a new merge order, and a refresh keeps the order on page two", async () => {
  using scratch = enrollmentScratch();
  const browser = await chromium.launch(launchOptions());
  try {
    const pages = await inboxPages(browser, scratch.directory);
    const rows = [pull(1), pull(2), pull(3), pull(4)];
    const shown = { items: readyItems(rows), rows, pageLimit: 2 };
    const page = await pages.open("#inbox?tab=merges", shown, {
      viewport: { width: 1280, height: 844 },
    });
    const results = page.locator(".inbox-merges");
    const titles = results.locator(".record-title");
    const pager = results.locator(".pagination");
    const order = (numbers: number[]) => numbers.map(pullTitle);
    const onPage = async (index: number) => {
      await pager
        .getByText(`Page ${index} · 2 shown`, { exact: true })
        .waitFor({ timeout: 5_000 });
    };
    await onPage(1);
    expect(await titles.allTextContents()).toEqual(order([2, 1]));
    await pager.getByRole("button", { name: "Next", exact: true }).click();
    await onPage(2);
    expect(await titles.allTextContents()).toEqual(order([4, 3]));
    await titles.first().focus();
    const refreshed = [pull(1), pull(2), pull(3, { priority: 1 }), pull(4)];
    await change(page, { ...shown, rows: refreshed });
    await onPage(2);
    expect(await titles.allTextContents()).toEqual(order([4, 3]));
    expect(await results.locator(".record-title:focus").textContent()).toBe(
      pullTitle(4),
    );
    await pager.getByRole("button", { name: "Previous", exact: true }).click();
    await onPage(1);
    expect(await titles.allTextContents()).toEqual(order([2, 1]));
  } finally {
    await browser.close();
  }
}, 30_000);

test("the legacy Merge page and ready title retain their repository-wide scope", async () => {
  using scratch = enrollmentScratch();
  const browser = await chromium.launch(launchOptions());
  try {
    const pages = await inboxPages(browser, scratch.directory);
    const ready = pull(1);
    const asked = pull(2, { ...waits, requestedReviewers: ["octo"] });
    const blocked = pull(3, waits);
    const page = await pages.open(
      "#inbox?tab=merges",
      {
        rows: [ready, asked, blocked],
        items: readyItems([ready]),
        capabilities: ["work.read"],
        logins: ["octo"],
      },
      { viewport: { width: 1280, height: 844 } },
    );
    const personal = page.locator(".inbox-merges .record-title");
    await personal.first().waitFor({ timeout: 5_000 });
    expect(await personal.allTextContents()).toEqual([pullTitle(2)]);
    expect(await page.title()).toBe("(1) Jig");
    await page.goto(new URL("#merge", page.url()).href);
    const legacy = page.locator(
      "main[data-section=merge] .results-panel .record-title",
    );
    await legacy.nth(2).waitFor({ timeout: 5_000 });
    expect(await legacy.allTextContents()).toEqual([
      pullTitle(1),
      pullTitle(2),
      pullTitle(3),
    ]);
    expect(await page.title()).toBe("(1) Jig");
  } finally {
    await browser.close();
  }
}, 30_000);
