// Scope: Last 24 hours and the review rounds in a real browser. Every figure of
// the day explains itself by hover, focus and tap, inside a phone's width; a
// thin part keeps its target; and the review rounds hold their room while read.
import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { HTMLElement, Window } from "happy-dom";
import { type Browser, chromium, type Page, webkit } from "playwright-core";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";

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
    const NOW = ${NOW};
    const host = (id, name, metrics) => ({
      hostId: id.repeat(32), displayName: name, hostKind: "shared",
      ownership: "fleet", ownerPrincipalId: null, status: "online",
      lastSeenAtMs: NOW - 120000, totalSlots: 8, usedSlots: 2,
      availableSlots: 6, activeAttemptCount: 2, metrics24h: metrics });
    const state = {
      phase: "live", now: NOW, scopeEpoch: 1, current: true,
      authority: { fleetScope: "all" },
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
    const payload = (rounds) => ({ covers: ["example/app"],
      workId: "pull:github.com:123:7", prNumber: 7, totalRounds: rounds.length,
      truncated: false, keptFromMs: null, rounds });
    window.answerRounds = () => {
      answers.with(payload([round(1, 1), round(2, 0), round(3, 0)]));
      answers.none(payload([]));
    };
    const pending = {
      workId: "pull:github.com:123:7", prNumber: 7, repoId: "example/app",
      title: "Changes ready for approval", state: "waiting",
      hostId: null, updatedAtMs: NOW, evidenceRevision: 1,
    };
    state.view.rows.set(pending.workId, pending);
    state.authority = { ...state.authority, principalKind: "human",
      capabilities: ["work.read", "work.operate"] };
    let publishCount = 0;
    const preview = { commit: "a".repeat(40), title: "Change a file", body: "",
      files: ["README.md"], protectedFiles: [] };
    const review = {
      ...viewer,
      show: async () => ({ row: pending, approvalHistory: {
        baseRef: "main", forgeDecision: "review-required", coverage: "complete", events: [],
      } }),
      workRounds: () => new Promise((done) => (answers.pending = done)),
      publication: async () => {
        const digest = new Uint8Array(await crypto.subtle.digest(
          "SHA-256", publicationPreviewBytes(preview)));
        const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
        return { attempt: 1, canApprove: !publishCount, canWithdraw: false,
          preview: { ...preview, digest: "sha256:" + hex } };
      },
      change: async (method, intent) => {
        if (method === "work.publication.decide" && intent.action === "approve")
          publishCount++;
      },
    };
    const detail = new WorkDetail(review, {
      root: document.createElement("div"), update() {}, dispose() {},
    });
    detail.root.id = "pending";
    main.append(detail.root);
    detail.update(state, { section: "work", workId: pending.workId });
    window.answerPending = () => answers.pending(payload([round(1, 0)]));`,
  );
  const built = await Bun.build({
    entrypoints: [entry, join(source, "styles.css")],
  });
  const script = await built.outputs
    .find((file) => file.path.endsWith(".js"))
    ?.text();
  const style = await built.outputs
    .find((file) => file.path.endsWith(".css"))
    ?.text();
  if (!script || !style) throw new Error("Missing script or stylesheet");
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
    return { text: node.textContent, left, right, top, bottom };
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
    await page.mouse.move(0, 0);
    await page.keyboard.press("Escape");
    for (const figure of figures) {
      const { x, y } = await atFigure(page, figure.key);
      if (input === "tap") await page.touchscreen.tap(x, y);
      else if (input === "hover") await page.mouse.move(x, y);
      else await page.locator(`[data-tip="${figure.key}"]`).focus();
      const open = await popover(page);
      if (!open || open.text !== figure.says) {
        fail(`${input} ${figure.key}: popover says ${open?.text}`);
        continue;
      }
      if (open.left < 0 || open.right > width)
        fail(`${figure.key}: popover cut off (${open.left}–${open.right})`);
      if (open.top < 0 || open.bottom > 900)
        fail(`${figure.key}: popover cut off vertically`);
      if (
        await page.$eval(
          ".act-pop",
          (node) => node.scrollWidth > node.clientWidth,
        )
      )
        fail(`${figure.key}: popover text overflows`);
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

async function checkPendingApproval(
  page: Page,
  name: string,
  width: number,
  theme: string,
  evidence: string | undefined,
  fail: (message: string) => void,
) {
  const phone = width < 600;
  const publish = page.getByRole("button", { name: "Publish", exact: true });
  await publish.scrollIntoViewIfNeeded();
  const target = await box(page, "#pending .publication-result button");
  const scrollY = () =>
    page.evaluate(() => (globalThis as unknown as Window).scrollY);
  const scrollBefore = await scrollY();
  await page.evaluate(() =>
    (globalThis as unknown as { answerPending(): void }).answerPending(),
  );
  await page.waitForSelector("#pending .wr-bar");
  const after = await box(page, "#pending .publication-result button");
  const scrollAfter = await scrollY();
  const moved = after.top + scrollAfter - (target.top + scrollBefore);
  if (Math.abs(moved) >= 0.5)
    fail(`Publish moved ${moved}px as unadvertised rounds arrived`);
  if (evidence)
    await page.screenshot({
      path: join(evidence, `${name}-${width}-${theme}-approval.png`),
      animations: "disabled",
    });
  const x = (target.left + target.right) / 2;
  const y = (target.top + target.bottom) / 2;
  if (phone) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  const recorded = page.getByText("Publish recorded. Waiting to publish.");
  if (
    !(await recorded.waitFor({ timeout: 1000 }).then(
      () => true,
      () => false,
    ))
  )
    fail("the original Publish target no longer approves");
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

    // Rounds: what stands below does not move when they arrive.
    const below = ["#with .detail-later", "#none .detail-later"];
    const before = await Promise.all(below.map((at) => box(page, at)));
    await page.evaluate(() =>
      (globalThis as unknown as { answerRounds(): void }).answerRounds(),
    );
    await page.waitForSelector("#with .wr-svg .wr-bar");
    await page.waitForFunction(() =>
      (globalThis as unknown as Window).document
        .querySelector("#none .wr-section")
        ?.textContent?.includes("No review rounds"),
    );
    for (const [index, at] of below.entries()) {
      const moved = Math.abs(
        (await box(page, at)).top - (before[index]?.top ?? 0),
      );
      if (moved >= 0.5) fail(`${at} moved ${moved}px as rounds arrived`);
    }

    await checkFigures(page, name, width, theme, evidence, fail);
    await checkPendingApproval(page, name, width, theme, evidence, fail);
    await checkBottomEdge(page, width, fail);
  } finally {
    await context.close();
  }
  return failures;
}

test("Last 24 hours explains every figure, and the rounds hold their room", async () => {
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
  for (const width of [390, 1440])
    for (const theme of ["light", "dark"])
      failures.push(
        ...(await check(browser, name, width, theme, code, evidence)),
      );
  expect(failures).toEqual([]);
}, 90_000);
