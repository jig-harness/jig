// Scope: shared browser checks for Last 24 hours and the review rounds, run by
// the phone (390 px) and desktop (1440 px) browser tests. Every figure of the
// day explains itself by hover, focus and tap, inside a phone's width; a thin
// part keeps its target; a part of a bar links to its items in Work by pointer,
// keyboard and finger; and the review rounds hold their room while read.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { HTMLElement, Window } from "happy-dom";
import { type Browser, chromium, type Page, webkit } from "playwright-core";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

declare const document: {
  fonts: Iterable<{ family: string; status: string }> & {
    status: string;
  };
};

const NOW = Date.UTC(2026, 0, 15, 12);
/** A finger's target, as `TOUCH_AIM_PX` in packages/app/src/day-tips.ts. */
const TOUCH_AIM_PX = 44;

async function build(directory: string) {
  const entry = join(directory, "day-chart.ts");
  const source = join(import.meta.dirname, "../../packages/app/src");
  await Bun.write(
    entry,
    `
    import { Activity } from "${source}/activity.ts";
    import { publicationPreviewBytes } from "${source}/../../protocol/src/publication-preview.ts";
    import { WorkDetail } from "${source}/work-detail.ts";
    import { WorkRoundsSection } from "${source}/work-rounds-section.ts";
    import { OpenWorkActions } from "${source}/open-work-actions.ts";
    const NOW = ${NOW};
    // An item asks for its publication again 15 seconds after each answer. The
    // page holds those timers, so that a check says when they run.
    const rereads = new Map();
    const { setTimeout: later, clearTimeout: forget } = window;
    let rereadId = -1;
    window.setTimeout = (run, ms, ...rest) => {
      if (ms !== 15_000) return later(run, ms, ...rest);
      rereads.set(--rereadId, run);
      return rereadId;
    };
    window.clearTimeout = (id) => { if (!rereads.delete(id)) forget(id); };
    window.publicationsRead = () => rereads.size;
    window.rereadPublications = () => {
      const due = [...rereads.values()];
      rereads.clear();
      for (const run of due) run();
    };
    const host = (id, name, metrics) => ({
      hostId: id.repeat(32), displayName: name, hostKind: "shared",
      ownership: "fleet", ownerPrincipalId: null, status: "online",
      lastSeenAtMs: NOW - 120000, totalSlots: 8, usedSlots: 2,
      availableSlots: 6, activeAttemptCount: 2, metrics24h: metrics });
    const state = {
      phase: "live", now: NOW, scopeEpoch: 1, current: true,
      authority: { fleetScope: "all", workFilters: ["endedOn"] },
      view: { rows: new Map(), inbox: new Map(), health: { hosts: [
        host("a", "Cedar", { completedAttempts: 300, failedAttempts: 1,
          abortedAttempts: 40, medianAttemptDurationMs: 1560000,
          slotUtilizationPct: 61.2 }),
        host("b", "A machine with a rather long name", {
          completedAttempts: 12, failedAttempts: 4, abortedAttempts: 2,
          medianAttemptDurationMs: 600000, slotUtilizationPct: null }),
        host("c", "Pine".repeat(25), undefined),
        host("d", "Birch", { completedAttempts: 0, failedAttempts: 0,
          abortedAttempts: 0, medianAttemptDurationMs: null, slotUtilizationPct: 0 }),
      ] } },
    };
    const viewer = { state, list: async () => ({ items: [], page: { nextCursor: null } }) };
    const main = document.createElement("main");
    main.className = "app-main";
    main.dataset.section = "work";
    const activity = new Activity(viewer, { on: true });
    main.append(activity.root);
    // The review rounds, with what stands below them in the panel: one item
    // whose row names three rounds, and one whose row names none.
    const answers = {};
    const panel = (id, expected) => {
      const aside = document.createElement("aside");
      aside.className = "work-detail";
      aside.id = id;
      const rounds = new WorkRoundsSection({ state,
        workRounds: () => new Promise((done) => (answers[id] = done)) });
      const below = document.createElement("section");
      below.className = "detail-body detail-later";
      below.innerHTML = "<section class='detail-section'><h3>Approval history</h3></section>";
      aside.append(rounds.root, below);
      main.append(aside);
      rounds.update(state, "pull:github.com:123:" + id.length, expected);
    };
    document.body.append(main);
    panel("with", { count: 3 });
    panel("none", undefined);
    const round = (n, failed) => ({ round: n, headSha: String(n).repeat(40),
      startedAtMs: NOW - (4 - n) * 3600000, endedAtMs: NOW - (3 - n) * 3600000,
      newComments: { kind: "measured", count: 5 - n },
      openThreads: { kind: "measured", count: 3 - n },
      openComments: { kind: "measured", count: 1 },
      failures: { kind: "measured", count: failed },
      conflicts: { kind: "measured", count: 0 } });
    const payload = (rounds, workId = "pull:github.com:123:7", prNumber = 7, extra = {}) => ({
      covers: ["example/app"], workId, prNumber,
      totalRounds: extra.totalRounds ?? rounds.length,
      truncated: extra.truncated ?? false,
      keptFromMs: extra.keptFromMs ?? null,
      rounds });
    window.answerRounds = () => {
      answers.with(payload([round(1, 1), round(2, 0), round(3, 0)]));
      answers.none(payload([]));
    };
    const head = "a".repeat(40);
    const pendingRow = (workId, prNumber) => ({
      workId, prNumber, repoId: "example/app",
      title: "Changes ready for approval", state: "waiting",
      hostId: null, updatedAtMs: NOW, evidenceRevision: 1,
      mergeTarget: { forgeId: "github.com", repoId: "example/app",
        pullId: workId, prNumber, headSha: head, baseSha: "b".repeat(40),
        baseRef: "main", evidenceRevision: 1 },
    });
    const pending = pendingRow("pull:github.com:123:7", 7);
    const pendingEmpty = pendingRow("pull:github.com:123:8", 8);
    const pendingFull = pendingRow("pull:github.com:123:9", 9);
    state.view.rows.set(pending.workId, pending);
    state.view.rows.set(pendingEmpty.workId, pendingEmpty);
    state.view.rows.set(pendingFull.workId, pendingFull);
    state.authority = { ...state.authority, principalKind: "human",
      capabilities: ["work.read", "work.operate"] };
    const published = new Set();
    const preview = { commit: "a".repeat(40), title: "Change a file", body: "",
      files: ["README.md"], protectedFiles: [] };
    const history = {
      baseRef: "main", forgeDecision: "review-required", coverage: "complete",
      events: [
        { eventId: "request-1", revision: 1, occurredAtMs: NOW - 60000,
          reviewerId: "reviewer", reviewerKind: "human", actorId: "reviewer",
          actorKind: "human", requestId: "request-1", action: "requested",
          requestedHeadSha: head },
        { eventId: "review-1", revision: 2, occurredAtMs: NOW - 30000,
          reviewerId: "reviewer", reviewerKind: "human", actorId: "reviewer",
          actorKind: "human", reviewId: "review-1", action: "approved",
          reviewedHeadSha: head },
      ],
    };
    const openWork = new OpenWorkActions(() => state);
    const review = {
      ...viewer,
      openWork,
      show: async (workId) => ({ row: state.view.rows.get(workId),
        approvalHistory: history, readPosition: { serial: 1, atMs: NOW } }),
      workRounds: (workId) => new Promise((done) => (answers[workId] = done)),
      publication: async (workId) => {
        const digest = new Uint8Array(await crypto.subtle.digest(
          "SHA-256", publicationPreviewBytes(preview)));
        const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
        return { attempt: 1, canApprove: !published.has(workId), canWithdraw: false,
          occurrenceId: "occurrence-1",
          preview: { ...preview, digest: "sha256:" + hex } };
      },
      change: async (method, intent) => {
        if (method === "work.publication.decide" && intent.action === "approve")
          published.add(intent.workId);
      },
    };
    const pendingDetail = (id, row) => {
      const detail = new WorkDetail(review, {
        root: document.createElement("div"), update() {}, dispose() {},
      });
      detail.root.id = id;
      main.append(detail.root);
      detail.update(state, { section: "work", workId: row.workId });
      return detail;
    };
    pendingDetail("pending-empty", pendingEmpty);
    pendingDetail("pending-full", pendingFull);
    let pendingView;
    window.showPending = () => {
      // The pending detail opens while the saved feed catches up, before live.
      state.phase = "catching-up";
      state.parallelWork = true;
      pendingView = pendingDetail("pending", pending);
    };
    window.goLivePending = () => {
      state.phase = "live";
      pendingView.update(state, { section: "work", workId: pending.workId });
    };
    window.answerPending = () =>
      answers[pending.workId](payload([round(1, 0)], pending.workId, pending.prNumber, {
        keptFromMs: NOW - 86_400_000,
      }));
    window.answerPendingEmpty = () =>
      answers[pendingEmpty.workId](payload([], pendingEmpty.workId, pendingEmpty.prNumber));
    const largestCount = Number.MAX_SAFE_INTEGER;
    window.answerPendingFull = () =>
      answers[pendingFull.workId](payload([
        {
          ...round(1, 0),
          round: 499,
          headSha: "4".repeat(40),
          newComments: { kind: "absent" },
          openThreads: { kind: "withheld" },
          failures: { kind: "withdrawn", atMs: NOW - 10_000 },
        },
        {
          ...round(2, 0),
          round: 500,
          headSha: "5".repeat(40),
          newComments: { kind: "measured", count: largestCount },
          openComments: undefined,
          openThreads: { kind: "measured", count: largestCount },
          failures: { kind: "measured", count: largestCount },
          conflicts: { kind: "measured", count: 1 },
          readLater: true,
        },
      ], pendingFull.workId, pendingFull.prNumber, {
        totalRounds: largestCount,
        truncated: true,
        keptFromMs: NOW - 86_400_000,
      }));`,
  );
  const built = await Bun.build({
    entrypoints: [entry, join(source, "styles.css")],
    loader: { ".ttf": "dataurl" },
  });
  const script = await built.outputs
    .find((file) => file.path.endsWith(".js"))
    ?.text();
  const style = await built.outputs
    .find((file) => file.path.endsWith(".css"))
    ?.text();
  if (!script || !style)
    throw new HubFixtureError("Missing script or stylesheet");
  return { script, style };
}

type Box = { left: number; right: number; top: number; bottom: number };
const box = (page: Page, selector: string): Promise<Box> =>
  page.$eval(selector, (node) => {
    const { left, right, top, bottom } = node.getBoundingClientRect();
    return { left, right, top, bottom };
  });

const atFigure = async (page: Page, key: string) => {
  const { left, right, top, bottom } = await box(page, `[data-tip="${key}"]`);
  return { x: (left + right) / 2, y: (top + bottom) / 2, width: right - left };
};

/** What the popover says and where it stands, if it is open. */
const popover = (page: Page) =>
  page.$eval(".act-pop", (node) => {
    if ((node as HTMLElement).hidden) return undefined;
    const { left, right, top, bottom } = node.getBoundingClientRect();
    const text = node.querySelector("span")?.textContent;
    const overflows = node.scrollWidth > node.clientWidth;
    return { text, left, right, top, bottom, overflows };
  });

async function checkBottomEdge(
  page: Page,
  width: number,
  fail: (message: string) => void,
): Promise<void> {
  const height = 300;
  await page.setViewportSize({ width, height });
  const key = `${"c".repeat(32)}:stale`;
  const figure = page.locator(`[data-tip="${key}"]`);
  await figure.evaluate((node, at) => {
    const { window } = globalThis as unknown as Window;
    window.scrollBy(0, node.getBoundingClientRect().bottom - at);
  }, height - 12);
  const { x, y } = await atFigure(page, key);
  await page.mouse.move(x, y);
  const tip = await popover(page);
  if (!tip || tip.top < 0 || tip.bottom > height)
    fail("the popover does not fit when its figure is at the bottom edge");
  if (
    await page.$eval(".act-pop", (node) => {
      const { document } = globalThis as unknown as Window;
      const rect = node.getBoundingClientRect();
      return (
        document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        ) === node
      );
    })
  )
    fail("the popover intercepts a press");
}

async function openFigure(page: Page, input: string, key: string) {
  // An open popover's link may stand over the next figure.
  if (input === "hover") await page.mouse.move(0, 0);
  await page.keyboard.press("Escape");
  if (input === "focus") {
    await page.locator(`[data-tip="${key}"]`).focus();
    return;
  }
  const { x, y } = await atFigure(page, key);
  if (input === "tap") await page.touchscreen.tap(x, y);
  else await page.mouse.move(x, y);
}

async function checkFigures(
  page: Page,
  name: string,
  width: number,
  theme: string,
  evidence: string | undefined,
  fail: (message: string) => void,
) {
  const phone = width < 600;
  // Every figure has one accessible name and opens the same sentence.
  const figures = await page.$$eval(".act-chart [data-tip]", (nodes) =>
    nodes.map((node) => ({
      key: (node as HTMLElement).dataset.tip ?? "",
      says: node.getAttribute("aria-label") ?? "",
    })),
  );
  if (figures.length < 12) fail(`only ${figures.length} figures`);
  const chart = page.locator(".act-chart");
  if (!(await chart.getAttribute("aria-label"))?.includes("arrow keys"))
    fail("the chart does not explain how to reach its figures by keyboard");
  for (const { key, says } of figures) {
    if (
      !says ||
      (await chart.getByRole("button", { name: says, exact: true }).count()) !==
        1
    )
      fail(`${key} needs one accessible name`);
  }
  for (const input of ["hover", "focus", "tap"]) {
    if (input !== "hover") await page.mouse.move(0, 0);
    for (const figure of figures) {
      await openFigure(page, input, figure.key);
      const open = await popover(page);
      if (!open || open.text !== figure.says) {
        fail(`${input} ${figure.key}: popover says ${open?.text}`);
        continue;
      }
      if (open.left < 0 || open.right > width)
        fail(`${figure.key}: popover cut off (${open.left}–${open.right})`);
      if (open.top < 0 || open.bottom > 900)
        fail(`${figure.key}: popover cut off vertically`);
      if (open.overflows) fail(`${figure.key}: popover text overflows`);
    }
  }
  if (evidence) {
    await page.keyboard.press("Escape");
    const total = figures.find(({ key }) => key.endsWith(":total"));
    if (total) {
      const { x, y } = await atFigure(page, total.key);
      if (phone) await page.touchscreen.tap(x, y);
      else await page.mouse.move(x, y);
    }
    await page.screenshot({
      path: join(evidence, `${name}-${width}-${theme}.png`),
      animations: "disabled",
    });
  }
  // A thin part: aimed at from beside it, through its wide neighbour.
  const thin = figures.find(({ key }) => key === `${"a".repeat(32)}:failed`);
  if (!thin) fail("no thin part");
  else {
    const { x, y, width: partWidth } = await atFigure(page, thin.key);
    if (partWidth >= 12) fail(`the thin part is ${partWidth}px wide`);
    const off = phone ? TOUCH_AIM_PX / 2 - 4 : 9;
    if (phone) await page.touchscreen.tap(x - off, y);
    else await page.mouse.click(x - off, y);
    if ((await popover(page))?.text !== thin.says)
      fail(`a thin part is not reached ${off}px away`);
    const focused = await page
      .locator(`[data-tip="${thin.key}"]`)
      .evaluate((node) => node === node.ownerDocument.activeElement);
    if (!focused) fail("a redirected press leaves focus on the wrong figure");
    // A tap elsewhere closes it.
    if (phone) await page.touchscreen.tap(width / 2, 880);
    else await page.mouse.click(width / 2, 880);
    if (await popover(page)) fail("a tap elsewhere leaves the popover open");
  }

  // Keyboard: one Tab stop, arrows move, Escape closes.
  await page.mouse.move(width / 2, 880);
  const stop = ".act-chart [data-tip][tabindex='0']";
  await page.focus(stop);
  const focused = await page.$eval(stop, (node) =>
    node.getAttribute("aria-label"),
  );
  if ((await popover(page))?.text !== focused) fail("focus opens no popover");
  await page.keyboard.press("Home");
  if ((await popover(page))?.text !== figures[0]?.says)
    fail("Home does not move to the first figure");
  await page.keyboard.press("ArrowRight");
  if ((await popover(page))?.text !== figures[1]?.says)
    fail("an arrow key does not move to the next figure");

  await page.keyboard.press("Escape");
  if (await popover(page)) fail("Escape leaves the popover open");
  const stops = await page.$$eval(
    ".act-chart [tabindex='0']",
    (nodes) => nodes.length,
  );
  if (stops !== 1) fail(`${stops} Tab stops in the chart`);
  // Leaving closes a popover that a pointer opened, or that a click did.
  const last = figures.at(-1);
  if (last) {
    const { x, y } = await atFigure(page, last.key);
    await page.mouse.move(x, y);
    await page.mouse.move(width / 2, 880);
    if (await popover(page)) fail("leaving keeps the popover open");
    await page.mouse.click(x, y);
    if (!(await popover(page))) fail("a click opens no popover");
    await page.mouse.move(width / 2, 880);
    if (await popover(page)) fail("leaving keeps a clicked popover open");
  }
  // The slot bar and percent share one accessible name and both take a tap.
  const slot = page.locator(`[data-tip="${"a".repeat(32)}:slots"]`);
  const slotName = await slot.getAttribute("aria-label");
  for (const at of [".act-track", ".act-count"]) {
    await page.touchscreen.tap(width / 2, 880);
    await slot.locator(at).tap();
    if ((await popover(page))?.text !== slotName)
      fail(`a tap on ${at} does not describe slot use`);
  }
}

/** The rounds stand before the approval history in reading order. */
const roundsBeforeHistory = (page: Page, id: string) =>
  page.$eval(`#${id}`, (root) => {
    const rounds = root.querySelector(".wr-section");
    const history = root.querySelector(".detail-later h3");
    // DOCUMENT_POSITION_FOLLOWING: the history comes after the rounds.
    return (
      rounds !== null &&
      history !== null &&
      (rounds.compareDocumentPosition(history) & 4) !== 0
    );
  });

const height = (found: Box) => found.bottom - found.top;

/** The chart and its reading fit inside their section without clipping. */
async function checkChartReadable(
  page: Page,
  id: string,
  fail: (message: string) => void,
) {
  const readable = await page.$eval(`#${id}`, (root) => {
    const section = root.querySelector(".wr-section");
    const svg = root.querySelector(".wr-svg");
    const wrap = svg?.parentElement;
    const reading = root.querySelector(".wr-reading");
    if (!section || !wrap || !svg || !reading) return false;
    const sRect = section.getBoundingClientRect();
    const wRect = wrap.getBoundingClientRect();
    const gRect = svg.getBoundingClientRect();
    const rRect = reading.getBoundingClientRect();
    const expectedH = (gRect.width * 186) / 390;
    return (
      gRect.width > 0 &&
      Math.abs(gRect.height - expectedH) < 2 &&
      wRect.height >= gRect.height - 0.5 &&
      gRect.top >= sRect.top - 0.5 &&
      gRect.bottom <= sRect.bottom + 0.5 &&
      rRect.bottom <= sRect.bottom + 0.5 &&
      wrap.scrollHeight <= wrap.clientHeight + 1 &&
      section.scrollHeight <= section.clientHeight + 1
    );
  });
  if (!readable) fail(`#${id} clips or shrinks the review rounds chart`);
}

async function checkPendingApproval(
  page: Page,
  name: string,
  width: number,
  theme: string,
  evidence: string | undefined,
  fail: (message: string) => void,
) {
  const phone = width < 600;
  await page.evaluate(() =>
    (globalThis as unknown as { showPending(): void }).showPending(),
  );
  const publish = page.locator("#pending .publication-result button");
  await publish.waitFor();
  await page.waitForSelector("#pending .detail-later h3");
  if (!(await page.$("#pending .wr-hold")))
    fail("the pending row names no rounds and holds no room for them");
  const beforeLive = await page.$eval(
    "#pending .wr-section",
    (node) => node.textContent ?? "",
  );
  if (!beforeLive.includes("Not live. Waiting for review rounds."))
    fail("the pending detail does not wait for the feed to go live");
  await publish.scrollIntoViewIfNeeded();
  const scrollY = () =>
    page.evaluate(() => (globalThis as unknown as Window).scrollY);
  const scrollBefore = await scrollY();
  const target = await box(page, "#pending .publication-result button");
  // Read layout and scroll together because scroll anchoring can adjust the
  // viewport between separate browser calls.
  const placedTop = (selector: string) =>
    page.$eval(selector, (node) => {
      const { top } = node.getBoundingClientRect();
      return top + (globalThis as unknown as Window).scrollY;
    });
  const publishBefore = await placedTop("#pending .publication-result button");
  const historyBefore = await placedTop("#pending .detail-later");
  const staysPut = async (stage: string) => {
    const publishMoved =
      (await placedTop("#pending .publication-result button")) - publishBefore;
    if (Math.abs(publishMoved) >= 0.5)
      fail(`Publish moved ${publishMoved}px ${stage}`);
    const historyMoved =
      (await placedTop("#pending .detail-later")) - historyBefore;
    if (Math.abs(historyMoved) >= 0.5)
      fail(`approval history moved ${historyMoved}px ${stage}`);
  };
  // Going live starts the rounds read; the room held before live keeps
  // Publish and approval history in place while the rounds load.
  await page.evaluate(() =>
    (globalThis as unknown as { goLivePending(): void }).goLivePending(),
  );
  await page.waitForFunction(() =>
    (globalThis as unknown as Window).document
      .querySelector("#pending .wr-section")
      ?.textContent?.includes("Loading review rounds"),
  );
  if (!(await page.$("#pending .wr-hold")))
    fail("the pending row drops its held room while loading rounds");
  await staysPut("while the rounds load");
  await page.evaluate(() =>
    (globalThis as unknown as { answerPending(): void }).answerPending(),
  );
  await page.waitForSelector("#pending .wr-bar");
  const scrollAfter = await scrollY();
  await staysPut("as unadvertised rounds arrived");
  const pendingNote = await page.$eval(
    "#pending .wr-note",
    (node) => node.textContent ?? "",
  );
  if (!pendingNote.includes("are no longer kept."))
    fail("the retained pending item shows no retention note");
  if (await page.$("#pending .wr-hold"))
    fail("the retained pending item keeps the loading hold");
  await checkChartReadable(page, "pending", fail);
  if (!(await roundsBeforeHistory(page, "pending")))
    fail("the pending item puts rounds after approval history");
  if (evidence)
    await page.screenshot({
      path: join(evidence, `${name}-${width}-${theme}-approval.png`),
      animations: "disabled",
    });
  const x = (target.left + target.right) / 2;
  const y = (target.top + target.bottom) / 2 - (scrollAfter - scrollBefore);
  if (phone) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  const recorded = page.getByText("Publish recorded. Waiting to publish.");
  if (
    !(await recorded.waitFor({ timeout: 1000 }).then(
      () => true,
      () => false,
    ))
  ) {
    fail("the original Publish target no longer approves");
    return;
  }
  // The answer to the recorded decision takes the button away.
  await publish
    .waitFor({ state: "detached", timeout: 10_000 })
    .catch((cause) => {
      throw new HubFixtureError(
        "waiting for Publish to leave the approved item",
        {
          cause,
        },
      );
    });
}

async function checkPendingEmpty(page: Page, fail: (message: string) => void) {
  const held = await page.$("#pending-empty .wr-hold");
  if (!held) fail("the pending row without a count holds no room");
  const loading = await box(page, "#pending-empty .wr-section");
  await page.evaluate(() =>
    (
      globalThis as unknown as { answerPendingEmpty(): void }
    ).answerPendingEmpty(),
  );
  await page.waitForFunction(() =>
    (globalThis as unknown as Window).document
      .querySelector("#pending-empty .wr-section")
      ?.textContent?.includes("No review rounds"),
  );
  const compact = await box(page, "#pending-empty .wr-section");
  if (height(compact) >= height(loading) / 2)
    fail(
      `an empty answer leaves the item panel ${height(compact)}px tall (held ${height(loading)}px)`,
    );
  if (await page.$("#pending-empty .wr-hold"))
    fail("an empty answer keeps the held room");
  if (await page.$("#pending-empty .wr-svg"))
    fail("an empty answer shows a chart");
  if (!(await roundsBeforeHistory(page, "pending-empty")))
    fail("the empty pending item puts rounds after approval history");
}

/** Every item on the page shows its approval history and its answered
 * publication, so nothing but the rounds is still to arrive. */
const pendingSettled = (page: Page, when: string) =>
  page
    .waitForFunction(
      () => {
        const { document, publicationsRead } =
          globalThis as unknown as Window & { publicationsRead(): number };
        const count = (selector: string) =>
          document.querySelectorAll(selector).length;
        return (
          publicationsRead() === count(".publication-review") &&
          count(".detail-later h3") === count(".detail-later")
        );
      },
      undefined,
      { timeout: 10_000 },
    )
    .catch((cause) => {
      throw new HubFixtureError(
        `waiting for the pending items' approval history and publication ${when}`,
        { cause },
      );
    });

async function checkPendingFull(page: Page, fail: (message: string) => void) {
  if (!(await page.$("#pending-full .wr-hold")))
    fail("the combined pending row without a count holds no room");
  // Read layout and scroll together because scroll anchoring can adjust the
  // viewport between separate browser calls.
  const historyTop = () =>
    page.$eval(
      "#pending-full .detail-later",
      (node) =>
        node.getBoundingClientRect().top +
        (globalThis as unknown as Window).scrollY,
    );
  const historyBefore = await historyTop();
  // A slow run reaches the items' next publication read here. The Publish
  // recorded on another item leaves this one as it is.
  await page.evaluate(() =>
    (
      globalThis as unknown as { rereadPublications(): void }
    ).rereadPublications(),
  );
  await pendingSettled(page, "after they were read again");
  await page.evaluate(() =>
    (
      globalThis as unknown as { answerPendingFull(): void }
    ).answerPendingFull(),
  );
  await page.waitForSelector("#pending-full .wr-note");
  const historyMoved = (await historyTop()) - historyBefore;
  if (Math.abs(historyMoved) >= 0.5)
    fail(`approval history moved ${historyMoved}px as combined rounds arrived`);
  const note = await page.$eval(
    "#pending-full .wr-note",
    (node) => node.textContent ?? "",
  );
  for (const part of [
    `Showing latest 2 of ${Number.MAX_SAFE_INTEGER} rounds.`,
    "are no longer kept.",
    "withheld",
    "withdrawn",
    "read from GitHub after they ended",
  ]) {
    if (!note.includes(part)) fail(`combined note omits "${part}"`);
  }
  const keys = await page.$$eval(
    "#pending-full .wr-key > span",
    (nodes) => nodes.length,
  );
  if (keys !== 4) fail(`combined legend has ${keys} items (expected 4)`);
  if (await page.$("#pending-full .wr-hold"))
    fail("the combined pending item keeps the loading hold");
  await checkChartReadable(page, "pending-full", fail);
  if (!(await roundsBeforeHistory(page, "pending-full")))
    fail("the combined pending item puts rounds after approval history");
}

const LINKED = `${"b".repeat(32)}:failed`;

/** The link of a part's popover: where it stands, and whether it has focus. */
const itemsLink = (page: Page) =>
  page.$eval(".act-pop-link", (node) => {
    const { document, window } = globalThis as unknown as Window;
    const link = node as unknown as HTMLElement;
    const pop = link.closest(".act-pop") as HTMLElement | null;
    if (link.hidden || pop?.hidden) return undefined;
    const { left, right, top, bottom } = link.getBoundingClientRect();
    return {
      left,
      right,
      top,
      bottom,
      href: link.getAttribute("href"),
      focused: document.activeElement === link,
      coarse: window.matchMedia("(pointer: coarse)").matches,
    };
  });

const address = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as Window).location.hash);

/** "Show these items" by pointer, keyboard and finger. */
async function checkItemsLink(
  page: Page,
  name: string,
  width: number,
  theme: string,
  evidence: string | undefined,
  fail: (message: string) => void,
) {
  const phone = width < 600;
  const expected = `#work?ended=${"b".repeat(32)}.failed`;
  const reset = async () => {
    await page.mouse.move(0, 0);
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const { history } = globalThis as unknown as Window;
      history.replaceState(null, "", "#");
    });
  };
  const fits = async (how: string) => {
    const link = await itemsLink(page);
    if (!link) {
      fail(`${how}: no link in the popover`);
      return undefined;
    }
    if (link.href !== expected) fail(`${how}: the link goes to ${link.href}`);
    if (link.left < 0 || link.right > width)
      fail(`${how}: the link is cut off`);
    const tall = link.bottom - link.top;
    if (tall < (link.coarse ? TOUCH_AIM_PX : 24) - 0.5)
      fail(`${how}: the link is ${tall}px tall`);
    return link;
  };
  // A pointer opens it and crosses over to the link without losing it.
  await reset();
  const at = await atFigure(page, LINKED);
  await page.mouse.move(at.x, at.y);
  const hovered = await fits("hover");
  if (hovered) {
    await page.mouse.move(
      (hovered.left + hovered.right) / 2,
      (hovered.top + hovered.bottom) / 2,
      { steps: 8 },
    );
    if (!(await itemsLink(page))) fail("the link goes away on the way to it");
    if (evidence && !phone)
      await page.screenshot({
        path: join(evidence, `${name}-${width}-${theme}-items-link.png`),
        animations: "disabled",
      });
    await page.mouse.click(
      (hovered.left + hovered.right) / 2,
      (hovered.top + hovered.bottom) / 2,
    );
    if ((await address(page)) !== expected) fail("a click on the link stays");
  }
  // The keyboard: Tab from the part reaches the link; Escape returns.
  await reset();
  await page.locator(`[data-tip="${LINKED}"]`).focus();
  await page.keyboard.press("Tab");
  if (!(await fits("keyboard"))?.focused) fail("Tab does not reach the link");
  await page.keyboard.press("Escape");
  if (await popover(page)) fail("Escape on the link leaves the popover open");
  const back = await page
    .locator(`[data-tip="${LINKED}"]`)
    .evaluate((node) => node === node.ownerDocument.activeElement);
  if (!back) fail("Escape on the link leaves focus off the part");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  if ((await address(page)) !== expected) fail("Enter on the link stays");
  // A finger: a tap opens it and a tap on the link follows it.
  await reset();
  await page.touchscreen.tap(at.x, at.y);
  const tapped = await fits("tap");
  if (tapped) {
    if (evidence && phone)
      await page.screenshot({
        path: join(evidence, `${name}-${width}-${theme}-items-link.png`),
        animations: "disabled",
      });
    await page.touchscreen.tap(
      (tapped.left + tapped.right) / 2,
      (tapped.top + tapped.bottom) / 2,
    );
    if ((await address(page)) !== expected) fail("a tap on the link stays");
  }
  await reset();
}

async function check(
  browser: Browser,
  name: string,
  width: number,
  theme: string,
  code: { script: string; style: string },
  evidence: string | undefined,
): Promise<string[]> {
  const phone = width < 600;
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    hasTouch: true,
  });
  const page = await context.newPage();
  if (phone && name === "chromium") {
    const cpu = await context.newCDPSession(page);
    await cpu.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  const failures: string[] = [];
  const fail = (what: string) =>
    failures.push(`${name} ${width} ${theme}: ${what}`);
  try {
    await page.route("https://dashboard.test/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await page.goto("https://dashboard.test/");
    await page.setContent(
      `<meta name="viewport" content="width=device-width, initial-scale=1"><html data-theme="${theme}"></html>`,
    );
    await page.evaluate((theme) => {
      const { document } = globalThis as unknown as Window;
      document.documentElement.dataset.theme = theme;
    }, theme);
    await page.addStyleTag({ content: code.style });
    await page.addScriptTag({ content: code.script });
    if (phone) await page.click(".act-toggle");
    if (await page.$(".act-day .act-key")) fail("the legend is still there");

    // Rounds: advertised rounds replace their held room without movement and
    // unadvertised rounds are held while read, then collapsed when empty.
    // The day chart above the panel can reflow when its font finishes loading.
    await page
      .waitForFunction(
        () =>
          document.fonts.status === "loaded" &&
          [...document.fonts].some(
            ({ family, status }) => family === "Manrope" && status === "loaded",
          ),
        undefined,
        { timeout: 10_000 },
      )
      .catch((cause) => {
        throw new HubFixtureError(
          "waiting for Manrope and dashboard layout before measuring review rounds",
          { cause },
        );
      });
    const before = await box(page, "#with .detail-later");
    const noneHeld = await page.$("#none .wr-hold");
    if (!noneHeld) fail("the row without a count holds no room");
    const noneLoading = await box(page, "#none .wr-section");
    await page.evaluate(() =>
      (globalThis as unknown as { answerRounds(): void }).answerRounds(),
    );
    await page.waitForSelector("#with .wr-svg .wr-bar");
    await page.waitForFunction(() =>
      (globalThis as unknown as Window).document
        .querySelector("#none .wr-section")
        ?.textContent?.includes("No review rounds"),
    );
    const moved = Math.abs(
      (await box(page, "#with .detail-later")).top - before.top,
    );
    if (moved >= 0.5)
      fail(`#with .detail-later moved ${moved}px as rounds arrived`);
    await checkChartReadable(page, "with", fail);
    const noneCompact = await box(page, "#none .wr-section");
    if (height(noneCompact) >= height(noneLoading) / 2)
      fail(
        `an empty answer leaves the item panel ${height(noneCompact)}px tall (held ${height(noneLoading)}px)`,
      );
    if ((await page.$("#none .wr-hold")) || (await page.$("#none .wr-svg")))
      fail("an empty answer keeps a chart or held room");
    for (const id of ["with", "none"]) {
      if (!(await roundsBeforeHistory(page, id)))
        fail(`#${id} puts rounds after approval history`);
    }

    await checkFigures(page, name, width, theme, evidence, fail);
    await checkItemsLink(page, name, width, theme, evidence, fail);
    await pendingSettled(page, "before measuring their rounds");
    await checkPendingApproval(page, name, width, theme, evidence, fail);
    await checkPendingEmpty(page, fail);
    await checkPendingFull(page, fail);
    await checkBottomEdge(page, width, fail);
  } catch (cause) {
    throw new HubFixtureError(`${name} ${width} ${theme}`, { cause });
  } finally {
    await context.close();
  }
  return failures;
}

export const DAY_CHART_TIMEOUT_MS = 90_000;

/** Runs every Last 24 hours and review-rounds check in light and dark themes at `width`. */
export async function checkDayChartWidth(width: number): Promise<string[]> {
  using scratch = enrollmentScratch();
  const code = await build(scratch.directory);
  const webkitPath = process.env.JIG_WORK_GROUP_WEBKIT;
  const name = webkitPath ? "webkit" : "chromium";
  await using browser = webkitPath
    ? await webkit.launch({ executablePath: webkitPath })
    : await chromium.launch({
        ...launchOptions(),
        args: ["--renderer-process-limit=1", "--no-zygote", "--disable-gpu"],
      });
  const evidence = process.env.JIG_WORK_GROUP_EVIDENCE;
  if (evidence) await mkdir(evidence, { recursive: true });
  const failures: string[] = [];
  for (const theme of ["light", "dark"])
    failures.push(
      ...(await check(browser, name, width, theme, code, evidence)),
    );
  return failures;
}
