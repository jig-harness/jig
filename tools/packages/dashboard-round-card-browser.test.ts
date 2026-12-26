// Scope: stopped-repair Inbox card sequences in Chromium at 390 px and 1280 px
// against the built Relay with controlled Hub replies.
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { chromium, type Page } from "playwright-core";
import {
  heartbeat,
  hello,
  scope,
  snapshot,
} from "../../packages/app/src/__tests__/fixtures.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";

const ROOT = join(import.meta.dirname, "../..");
const REPO = "bramblequay/ledger";
const WORK_ID = "pull:github.com:1001:42";
const INBOX_ID = `round:${WORK_ID}:2:no-progress`;
const OCC_1 = `one-more-round:${WORK_ID}:${"a".repeat(40)}:2`;
const OCC_2 = `one-more-round:${WORK_ID}:${"b".repeat(40)}:2`;
const ASK_TITLE =
  "Repairs stopped on “Export report”: one more round, or stop?";
const PLAIN_TITLE = "Repairs stopped on “Export report”";

const makeItem = (occurrenceId: string): ViewerInboxItem => ({
  inboxId: INBOX_ID,
  occurrenceId,
  workId: WORK_ID,
  repoId: REPO,
  category: "budget-exhausted",
  summary: "Two repair rounds made no progress: PR #42 · Export report",
  createdAtMs: Date.now() - 60_000,
});

const makeRow = (over: Partial<ViewerRowUpdate> = {}): ViewerRowUpdate => ({
  workId: WORK_ID,
  repoId: REPO,
  prNumber: 42,
  title: "Export report",
  state: "waiting",
  evidenceRevision: 1,
  updatedAtMs: Date.now(),
  url: "https://github.com/bramblequay/ledger/pull/42",
  reason: "Two repair rounds in a row left the commit as it was.",
  ...over,
});

interface BatchDelta {
  readonly updates?: readonly ViewerRowUpdate[];
  readonly removals?: readonly string[];
  readonly inboxUpdates?: readonly ViewerInboxItem[];
  readonly inboxRemovals?: readonly string[];
}

async function waitFor<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last = await read();
  while (!ok(last) && Date.now() < end) {
    await Bun.sleep(40);
    last = await read();
  }
  return last;
}

async function mountRelay(
  page: Page,
  assets: string,
  initial: {
    readonly inbox: readonly ViewerInboxItem[];
    readonly rows: readonly ViewerRowUpdate[];
    readonly holdWorkShow?: boolean;
    readonly holdRetry?: boolean;
    readonly outcome?:
      | "recorded"
      | "applied"
      | "rejected"
      | "expired"
      | "superseded";
  },
) {
  let seq = snapshot.streamSeq;
  let cursor = snapshot.cursor;
  let outcome = initial.outcome ?? "recorded";
  const pendingBatches: BatchDelta[] = [];
  let waitingPoll: ((delta: BatchDelta | null) => void) | undefined;
  const showGate = initial.holdWorkShow
    ? Promise.withResolvers<ViewerRowUpdate | null>()
    : undefined;
  const retryGate = initial.holdRetry
    ? Promise.withResolvers<"recorded">()
    : undefined;
  const retryRequested = Promise.withResolvers<void>();
  const showRequested = Promise.withResolvers<void>();
  let batchServed = Promise.withResolvers<void>();

  const stamp = () => {
    const now = Date.now();
    return {
      ...scope,
      serverTimeMs: now,
      grantExpiresAtMs: now + 3_600_000,
    };
  };

  const pushBatch = (delta: BatchDelta) => {
    batchServed = Promise.withResolvers<void>();
    if (waitingPoll) {
      const wake = waitingPoll;
      waitingPoll = undefined;
      wake(delta);
    } else {
      pendingBatches.push(delta);
    }
    return batchServed.promise;
  };

  const closePolls = () => {
    if (waitingPoll) {
      const wake = waitingPoll;
      waitingPoll = undefined;
      wake(null);
    }
    retryGate?.resolve("recorded");
    showGate?.resolve(null);
  };

  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      if (path === "/auth/me") {
        await route.fulfill({
          status: 200,
          json: { csrfToken: "c".repeat(32) },
        });
        return;
      }
      const file = join(assets, path === "/" ? "relay.html" : path.slice(1));
      if (await Bun.file(file).exists()) {
        await route.fulfill({ path: file });
      } else {
        await route.fulfill({ status: 404 });
      }
      return;
    }
    const { kind, id } = request.postDataJSON() as { kind: string; id: string };
    const reply = (replyKind: string, payload: object, status = 200) =>
      route.fulfill({
        status,
        json: { kind: replyKind, v: 1, id: `ans-${id}`, replyTo: id, payload },
      });

    if (kind === "viewer.hello") {
      await reply("viewer.hello", {
        ...hello,
        ...stamp(),
        capabilities: ["work.read", "work.operate"],
        principalKind: "human",
        csrfToken: "c".repeat(32),
      });
      return;
    }
    if (kind === "viewer.snapshot") {
      await reply("viewer.snapshot", {
        ...snapshot,
        ...stamp(),
        streamSeq: seq,
        cursor,
        rows: [...initial.rows],
        inbox: [...initial.inbox],
      });
      return;
    }
    if (kind === "viewer.changes") {
      let delta = pendingBatches.shift();
      if (!delta) {
        delta =
          (await new Promise<BatchDelta | null>((resolve) => {
            const timer = setTimeout(() => {
              if (waitingPoll === wake) waitingPoll = undefined;
              resolve(null);
            }, 500);
            const wake = (next: BatchDelta | null) => {
              clearTimeout(timer);
              resolve(next);
            };
            waitingPoll = wake;
          })) ?? undefined;
      }
      if (!delta) {
        await reply("viewer.batch", {
          ...heartbeat,
          ...stamp(),
          streamSeq: seq,
          cursor,
          updates: [],
          removals: [],
        });
        return;
      }
      seq += 1;
      cursor = `feed-${seq}`;
      await reply("viewer.batch", {
        ...heartbeat,
        ...stamp(),
        streamSeq: seq,
        cursor,
        updates: [...(delta.updates ?? [])],
        removals: [...(delta.removals ?? [])],
        ...(delta.inboxUpdates
          ? { inboxUpdates: [...delta.inboxUpdates] }
          : {}),
        ...(delta.inboxRemovals
          ? { inboxRemovals: [...delta.inboxRemovals] }
          : {}),
      });
      batchServed.resolve();
      return;
    }
    if (kind === "work.show") {
      showRequested.resolve();
      const loaded = showGate
        ? await showGate.promise
        : (initial.rows[0] ?? null);
      if (!loaded) {
        await reply("error", { code: "not-found", reason: "Not found" }, 404);
        return;
      }
      await reply("work.show", {
        ...stamp(),
        row: loaded,
        activeAttempt: null,
      });
      return;
    }
    if (kind === "work.retry" || kind === "work.stop") {
      if (kind === "work.retry") retryRequested.resolve();
      const state =
        kind === "work.retry" && retryGate
          ? await retryGate.promise
          : "recorded";
      const s = stamp();
      await reply("request.recorded", {
        requestId: `req-${kind}`,
        requestRevision: 1,
        state,
        recordedAtMs: s.serverTimeMs,
        grantRevision: s.grantRevision,
        grantExpiresAtMs: s.grantExpiresAtMs,
        serverTimeMs: s.serverTimeMs,
      });
      return;
    }
    if (kind === "request.show") {
      const s = stamp();
      await reply("request.status", {
        requestId: "req-work.stop",
        requestRevision: 2,
        verb: "work.stop",
        targetId: WORK_ID,
        state: outcome,
        recordedAtMs: s.serverTimeMs - 1000,
        updatedAtMs: s.serverTimeMs,
        grantRevision: s.grantRevision,
        grantExpiresAtMs: s.grantExpiresAtMs,
        serverTimeMs: s.serverTimeMs,
      });
      return;
    }
    await reply("error", { code: "not-found", reason: "Unhandled" }, 404);
  });

  await page.goto(`${ORIGIN}/#inbox/${encodeURIComponent(INBOX_ID)}`, {
    waitUntil: "domcontentloaded",
  });
  await page.locator(`main[data-section="inbox"]`).waitFor();
  await page.getByText("Live", { exact: true }).waitFor();

  return {
    pushBatch,
    closePolls,
    setOutcome: (next: typeof outcome) => {
      outcome = next;
    },
    waitRetrySent: () => retryRequested.promise,
    releaseRetry: () => retryGate?.resolve("recorded"),
    waitWorkShow: () => showRequested.promise,
    resolveWorkShow: (row: ViewerRowUpdate | null) => showGate?.resolve(row),
  };
}

async function readCard(page: Page) {
  return await page.locator("body").evaluate((body, inboxId) => {
    const doc = body.ownerDocument;
    const detail = doc.querySelector("aside.work-detail");
    const rowTitle =
      [...doc.querySelectorAll(".inbox-row .record-title")].find(
        (node) => node.getAttribute("data-focus") === inboxId,
      )?.textContent ?? "";
    const cardTitle = detail?.querySelector("h2")?.textContent ?? "";
    const guidance =
      detail?.querySelector(".inbox-guidance")?.textContent ?? "";
    const allButtons = [...(detail?.querySelectorAll("button") ?? [])].filter(
      (b) => !b.closest("[hidden]"),
    );
    const enabled = allButtons
      .filter((b) => !b.disabled)
      .map((b) => b.textContent ?? "");
    const disabled = allButtons
      .filter((b) => b.disabled)
      .map((b) => b.textContent ?? "");
    const detailText = detail?.textContent ?? "";
    const overflow =
      doc.documentElement.scrollWidth > doc.documentElement.clientWidth;
    return {
      rowTitle,
      cardTitle,
      guidance,
      enabled,
      disabled,
      detailText,
      overflow,
    };
  }, INBOX_ID);
}

async function runSequence1(page: Page, relayDir: string): Promise<void> {
  const hub = await mountRelay(page, relayDir, {
    inbox: [makeItem(OCC_1)],
    rows: [makeRow()],
    holdRetry: true,
  });
  try {
    const initial = await waitFor(
      () => readCard(page),
      (s) => s.enabled.length === 2,
    );
    expect(initial.enabled).toEqual(["One more round", "Stop here"]);
    await page.getByRole("button", { name: "One more round" }).click();
    await page.getByRole("button", { name: "Ask for one round" }).click();
    await hub.waitRetrySent();
    const sending = await waitFor(
      () => readCard(page),
      (s) => s.detailText.includes("sending…"),
    );
    expect(sending.rowTitle).toBe(PLAIN_TITLE);
    expect(sending.cardTitle).toBe(PLAIN_TITLE);
    expect(sending.enabled).toEqual([]);

    // New occurrence arrives while the old write is still unacknowledged.
    await hub.pushBatch({ inboxUpdates: [makeItem(OCC_2)] });
    const moved = await waitFor(
      () => readCard(page),
      (s) => s.enabled.length === 2 && !s.detailText.includes("sending…"),
      1_500,
    );
    expect(moved.rowTitle).toBe(ASK_TITLE);
    expect(moved.cardTitle).toBe(ASK_TITLE);
    expect(moved.enabled).toEqual(["One more round", "Stop here"]);
    expect(moved.disabled).toEqual([]);
    expect(moved.detailText).not.toContain("sending…");
    expect(moved.overflow).toBe(false);

    // Late old reply arrives after the occurrence moved on.
    hub.releaseRetry();
    await Bun.sleep(150);
    const afterLate = await readCard(page);
    expect(afterLate.rowTitle).toBe(ASK_TITLE);
    expect(afterLate.cardTitle).toBe(ASK_TITLE);
    expect(afterLate.enabled).toEqual(["One more round", "Stop here"]);
    expect(afterLate.disabled).toEqual([]);
    expect(afterLate.detailText).not.toContain("not applied it yet");
    expect(afterLate.detailText).not.toContain("Check outcome");

    // Removing the new occurrence leaves no false receipt for it.
    await hub.pushBatch({ inboxRemovals: [INBOX_ID] });
    const gone = await waitFor(
      () => readCard(page),
      (s) => s.detailText.includes("no longer in your Inbox"),
      2_000,
    );
    expect(gone.detailText).toContain("no longer in your Inbox");
    expect(gone.detailText).not.toContain("Decision receipt");
  } finally {
    hub.closePolls();
  }
}

async function runSequence2(
  page: Page,
  relayDir: string,
  supplyRow: boolean,
): Promise<void> {
  const hub = await mountRelay(page, relayDir, {
    inbox: [makeItem(OCC_1)],
    rows: [],
    holdWorkShow: true,
  });
  try {
    await hub.waitWorkShow();
    await Bun.sleep(80);
    const waiting = await readCard(page);
    expect(waiting.rowTitle).toBe(PLAIN_TITLE);
    expect(waiting.cardTitle).toBe(PLAIN_TITLE);
    expect(waiting.guidance).not.toContain("One more round");
    expect(waiting.guidance).not.toContain("Stop here");
    expect(waiting.enabled).toEqual([]);
    expect(waiting.disabled).toEqual([]);
    expect(waiting.overflow).toBe(false);

    if (supplyRow) {
      hub.resolveWorkShow(makeRow());
      const loaded = await waitFor(
        () => readCard(page),
        (s) =>
          s.enabled.length === 2 &&
          s.rowTitle === ASK_TITLE &&
          s.cardTitle === ASK_TITLE,
        1_500,
      );
      expect(loaded.enabled).toEqual(["One more round", "Stop here"]);
      expect(loaded.disabled).toEqual([]);
      expect(loaded.rowTitle).toBe(ASK_TITLE);
      expect(loaded.cardTitle).toBe(ASK_TITLE);
      expect(loaded.guidance).toContain("One more round");
      expect(loaded.guidance).toContain("Stop here");
      expect(loaded.overflow).toBe(false);
    } else {
      hub.resolveWorkShow(null);
      const missing = await waitFor(
        () => readCard(page),
        (s) => s.guidance.includes("not available"),
        1_500,
      );
      expect(missing.rowTitle).toBe(PLAIN_TITLE);
      expect(missing.cardTitle).toBe(PLAIN_TITLE);
      expect(missing.guidance).toContain("not available");
      expect(missing.guidance).not.toContain("One more round");
      expect(missing.guidance).not.toContain("Stop here");
      expect(missing.enabled).toEqual([]);
      expect(missing.disabled).toEqual([]);
    }
  } finally {
    hub.closePolls();
  }
}

async function runSequence3(page: Page, relayDir: string): Promise<void> {
  const hub = await mountRelay(page, relayDir, {
    inbox: [makeItem(OCC_1)],
    rows: [makeRow()],
    outcome: "rejected",
  });
  try {
    await waitFor(
      () => readCard(page),
      (s) => s.enabled.length === 2,
    );
    await page.getByRole("button", { name: "Stop here" }).click();
    await page.getByRole("button", { name: "Stop the rounds" }).click();
    await waitFor(
      () => readCard(page),
      (s) => s.enabled.includes("Check outcome"),
    );
    await page.getByRole("button", { name: "Check outcome" }).click();
    const rejected = await waitFor(
      () => readCard(page),
      (s) => s.detailText.includes("Stop: rejected."),
    );
    expect(rejected.detailText).toContain(
      "Stop: rejected. Review the latest evidence.",
    );
    expect(rejected.enabled).toEqual([]);

    await hub.pushBatch({
      updates: [makeRow({ evidenceRevision: 2, blockerKinds: ["stopped"] })],
    });
    await Bun.sleep(150);
    const afterRow = await readCard(page);
    expect(afterRow.detailText).toContain(
      "Stop: rejected. Review the latest evidence.",
    );
    expect(afterRow.detailText).not.toContain("Stop: applied.");
    expect(afterRow.rowTitle).toBe(PLAIN_TITLE);
    expect(afterRow.cardTitle).toBe(PLAIN_TITLE);
    expect(afterRow.enabled).toEqual([]);
    expect(afterRow.overflow).toBe(false);
  } finally {
    hub.closePolls();
  }
}

test("all three stopped-repair card sequences hold in Chromium at 390 px and 1280 px", async () => {
  await prepareProtocol();
  using scratch = enrollmentScratch();
  const relayDir = join(scratch.directory, "relay");
  await buildPackage(ROOT, "packages/app", relayDir);
  const browser = await chromium.launch(launchOptions());
  try {
    for (const width of [390, 1280]) {
      const mobile = width === 390;
      const runInPage = async (fn: (page: Page) => Promise<void>) => {
        const page = await browser.newPage({
          viewport: { width, height: 900 },
          isMobile: mobile,
          hasTouch: mobile,
          serviceWorkers: "block",
        });
        try {
          await fn(page);
        } finally {
          await page.unrouteAll({ behavior: "ignoreErrors" });
          await page.close();
        }
      };
      await runInPage((page) => runSequence1(page, relayDir));
      await runInPage((page) => runSequence2(page, relayDir, true));
      await runInPage((page) => runSequence2(page, relayDir, false));
      await runInPage((page) => runSequence3(page, relayDir));
    }
  } finally {
    await browser.close();
  }
}, 90_000);
