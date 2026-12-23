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
        host("c", "Pine", undefined),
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
    };`,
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

/** What the popover says and where it stands, if it is open. */
const popover = (page: Page) =>
  page.$eval(".act-pop", (node) => {
    if ((node as HTMLElement).hidden) return undefined;
    const { left, right, top, bottom } = node.getBoundingClientRect();
    return { text: node.textContent, left, right, top, bottom };
  });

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
    hasTouch: phone,
  });
  const page = await context.newPage();
  const failures: string[] = [];
  const fail = (what: string) =>
    failures.push(`${name} ${width} ${theme}: ${what}`);
  try {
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
    if (await page.$(".act-hosts .act-key")) fail("the legend is still there");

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

    // Every figure: hover shows its own words, inside the window.
    const figures = await page.$$eval(".act-chart [data-tip]", (nodes) =>
      nodes.map((node) => {
        const r = node.getBoundingClientRect();
        return {
          key: (node as HTMLElement).dataset.tip ?? "",
          says: node.getAttribute("aria-label") ?? "",
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          width: r.width,
        };
      }),
    );
    if (figures.length < 12) fail(`only ${figures.length} figures`);
    for (const figure of figures) {
      if (!figure.says) fail(`${figure.key} says nothing`);
      if (phone) await page.touchscreen.tap(figure.x, figure.y);
      else await page.mouse.move(figure.x, figure.y);
      const open = await popover(page);
      if (!open || open.text !== figure.says) {
        fail(`${figure.key}: popover says ${open?.text}`);
        continue;
      }
      if (open.left < 0 || open.right > width)
        fail(`${figure.key}: popover cut off (${open.left}–${open.right})`);
    }
    if (evidence) {
      const thin = figures.find(({ key }) => key.endsWith(":total"));
      if (thin) {
        if (phone) await page.touchscreen.tap(thin.x, thin.y);
        else await page.mouse.move(thin.x, thin.y);
      }
      await page.screenshot({
        path: join(evidence, `${name}-${width}-${theme}.png`),
      });
    }

    // A thin part: aimed at from beside it, through its wide neighbour.
    const thin = figures.find(({ key }) => key === `${"a".repeat(32)}:failed`);
    if (!thin || thin.width >= 12) fail(`no thin part (${thin?.width})`);
    else {
      const off = phone ? 18 : 9;
      if (phone) await page.touchscreen.tap(thin.x - off, thin.y);
      else await page.mouse.click(thin.x - off, thin.y);
      if ((await popover(page))?.text !== thin.says)
        fail(`a thin part is not reached ${off}px away`);
      // A tap elsewhere closes it.
      if (phone) await page.touchscreen.tap(width / 2, 880);
      else await page.mouse.click(width / 2, 880);
      if (await popover(page)) fail("a tap elsewhere leaves the popover open");
    }

    // Keyboard: one Tab stop, arrows move, Escape closes.
    if (!phone) {
      await page.mouse.move(width / 2, 880);
      const stop = ".act-chart [data-tip][tabindex='0']";
      await page.focus(stop);
      const focused = await page.$eval(stop, (node) =>
        node.getAttribute("aria-label"),
      );
      if ((await popover(page))?.text !== focused)
        fail("focus opens no popover");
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
      if (last) await page.mouse.move(last.x, last.y);
      await page.mouse.move(width / 2, 880);
      if (await popover(page)) fail("leaving keeps the popover open");
      if (last) await page.mouse.click(last.x, last.y);
      if (!(await popover(page))) fail("a click opens no popover");
      await page.mouse.move(width / 2, 880);
      if (await popover(page)) fail("leaving keeps a clicked popover open");
    } else {
      // A small figure at the chart's edge keeps its target past that edge.
      const edge = figures.find(({ key }) => key.endsWith(":slots:pct"));
      const chart = await box(page, ".act-chart");
      if (edge) {
        const x = chart.right + 6;
        if (Math.abs(x - edge.x) >= TOUCH_AIM_PX / 2)
          fail(`the edge figure is too wide to test (${edge.width}px)`);
        await page.touchscreen.tap(x, edge.y);
        if ((await popover(page))?.text !== edge.says)
          fail("a tap just past the chart's edge misses its figure");
      }
    }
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
