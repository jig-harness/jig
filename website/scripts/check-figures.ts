/** After a build, from website/: bun scripts/check-figures.ts [path…]
 * Presses every control of every figure that explains its parts, in the built
 * site, and measures where the answer shows. It fails when
 *  - on a laptop's window of 1440 by 790, the first figure of a page does not
 *    lie in view with its explanation before anyone scrolls, or a later one
 *    does not fit into the window once scrolled to;
 *  - on 1280 by 720, a control of the first figure or the beginning of its
 *    explanation lies outside the unscrolled window;
 *  - on a phone (390 by 700), a control and its explanation do not fit into
 *    the window together;
 *  - a press moves the page: its height, scroll position, headline, address
 *    or history;
 *  - a press does not show the part it names, or, where the reader sets an
 *    issue, not the level, effort and reasons that follow from it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { cli } from "../../lib/cli.ts";
import { choiceOf, type Issue } from "../src/lib/model-choice.ts";
import { dist, launch, serve } from "./built-site.ts";

/** The visitor pages with such figures, and how many each has: a figure that
 * loses its marker would otherwise go unpressed and unnoticed. */
const PAGES: Readonly<Record<string, number>> = {
  "/": 1,
  "/factory/": 2,
  "/factory/line/": 1,
  "/factory/unattended/": 2,
  "/factory/architecture/": 3,
  "/adopt/": 3,
  "/models-and-learning/": 4,
};
const WINDOWS = [
  { name: "laptop", width: 1440, height: 790 },
  { name: "small laptop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 700 },
] as const;
type Window = (typeof WINDOWS)[number];
const FIGURES = "[data-picks], [data-steps], [data-next], [data-choice]";
const CONTROLS = "[data-pick], [data-go], label:has(input)";
/** A heading and the first line under it. */
const BEGINNING = 64;
/** Pages looked at side by side. */
const ABREAST = 6;

const problems: string[] = [];
let presses = 0;

/** Where a pressed control and the text it chose are, and how the page is. */
const look = (page: Page, figure: number, control: number) =>
  page.evaluate(
    ([figures, controls, f, c]) => {
      const root = document.querySelectorAll<HTMLElement>(figures)[f];
      const pressed = root?.querySelectorAll<HTMLElement>(controls)[c];
      const said = root?.matches("[data-next]")
        ? root.querySelector("ol")
        : root?.querySelector<HTMLElement>(".stack > .now");
      if (!root || !pressed || !said) return undefined;
      const part = (e: Element) => {
        const { top, bottom, left, right } = e.getBoundingClientRect();
        return { top, bottom, left, right };
      };
      return {
        figure: part(root),
        control: part(pressed),
        said: part(said),
        answer: {
          pick: pressed.dataset.pick,
          shown: said.dataset.for,
          chosen: pressed.getAttribute("aria-pressed"),
        },
        issue: root.matches("[data-choice]")
          ? {
              set: [
                ...new FormData(root.querySelector("form") ?? undefined),
              ].map(([name, value]) => [name, String(value)]),
              shown: [
                root.dataset.level,
                root.dataset.at,
                said.dataset.reason,
                root.querySelector<HTMLElement>("[data-raise].now")?.dataset
                  .raise,
              ].join(" "),
            }
          : undefined,
        name: (pressed.getAttribute("aria-label") ?? pressed.textContent)
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 40),
        page: {
          height: document.documentElement.scrollHeight,
          scroll: Math.round(scrollY),
          headline: document.querySelector("h1")?.textContent,
          address: location.href,
          history: history.length,
        },
      };
    },
    [FIGURES, CONTROLS, figure, control] as const,
  );
type Look = NonNullable<Awaited<ReturnType<typeof look>>>;

const px = Math.round;
const topOf = ({ control, said }: Look) => Math.min(control.top, said.top);

/** What a visitor with each window does not see of the figure, if anything. */
const UNSEEN = {
  laptop(at: Look, first: boolean): string | undefined {
    const { said, figure } = at;
    const tall = px(figure.bottom - figure.top);
    if (!first) return tall > 790 ? `the figure is ${tall}px tall` : undefined;
    const ends = Math.max(said.bottom, figure.bottom);
    return topOf(at) < 0 || ends > 790
      ? `the explanation ends at ${px(said.bottom)}px, the figure at ${px(figure.bottom)}px`
      : undefined;
  },
  "small laptop"(at: Look, first: boolean): string | undefined {
    const { control, said } = at;
    const begun = Math.min(said.bottom, said.top + BEGINNING);
    const ends = Math.max(control.bottom, begun);
    return first && (topOf(at) < 0 || ends > 720)
      ? `the control ends at ${px(control.bottom)}px and the explanation begins at ${px(said.top)}px`
      : undefined;
  },
  phone(at: Look): string | undefined {
    const ends = Math.max(at.control.bottom, at.said.bottom);
    const both = px(ends - topOf(at));
    return both > 700
      ? `the control and its explanation take ${both}px`
      : undefined;
  },
};

/** What a press changed on the page around the figure. */
function moved({ page: before }: Look, { page: after }: Look): string[] {
  const keys = ["height", "scroll", "headline", "address", "history"] as const;
  return keys
    .filter((key) => before[key] !== after[key])
    .map(
      (key) => `the page's ${key} went from ${before[key]} to ${after[key]}`,
    );
}

/** What a press should have shown and did not. */
function unanswered({ answer, issue }: Look): string[] {
  if (issue) {
    const set = Object.fromEntries(issue.set);
    const { level, effort, reason, raise } = choiceOf({
      kind: set.kind as Issue["kind"],
      size: set.size as Issue["size"],
      sensitive: "sensitive" in set,
      review: "review" in set,
    });
    const due = [level, effort, reason, raise].join(" ");
    return issue.shown === due
      ? []
      : [`the figure shows "${issue.shown}", not "${due}"`];
  }
  const { pick, shown, chosen } = answer;
  return pick === undefined || (shown === pick && chosen === "true")
    ? []
    : [`the figure shows "${shown}", not "${pick}"`];
}

/** Presses one control and says what is wrong after it. */
async function pressOne(page: Page, figure: number, c: number, window: Window) {
  const first = figure === 0;
  // Reaching a figure further down, or on a phone, is the visitor's scroll.
  if (!first || window.name === "phone")
    await page
      .locator(FIGURES)
      .nth(figure)
      .locator(CONTROLS)
      .nth(c)
      .evaluate((e) =>
        e.scrollIntoView({ block: "center", behavior: "instant" }),
      );
  const before = await look(page, figure, c);
  if (!before) return ["a control has no explanation"];
  const { left, right, top, bottom } = before.control;
  await page.mouse.click((left + right) / 2, (top + bottom) / 2);
  presses += 1;
  // The answer fades in for a quarter of a second, in its place.
  await page.waitForTimeout(40);
  const after = await look(page, figure, c);
  if (!after) return [`"${before.name}" shows no explanation`];
  const missed = UNSEEN[window.name](after, first);
  return [
    ...(missed ? [missed] : []),
    ...moved(before, after),
    ...unanswered(after),
  ].map((what) => `after "${after.name}", ${what}`);
}

async function pressAll(page: Page, path: string, window: Window) {
  const figures = page.locator(FIGURES);
  const found = await figures.count();
  if (found !== PAGES[path])
    problems.push(
      `${path} at ${window.width}: ${found} figures, not ${PAGES[path]}`,
    );
  for (let f = 0; f < found; f += 1) {
    const controls = await figures.nth(f).locator(CONTROLS).count();
    const where = `${path} at ${window.width}x${window.height}, figure ${f + 1}`;
    if (!controls) problems.push(`${where}: no control to press`);
    for (let c = 0; c < controls; c += 1)
      for (const what of await pressOne(page, f, c, window))
        problems.push(`${where}: ${what}`);
  }
}

async function visit(
  browser: Browser,
  origin: string,
  path: string,
  window: Window,
) {
  const { width, height } = window;
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  await page.goto(origin + path);
  await page.evaluate(() => document.fonts.ready);
  await pressAll(page, path, window);
  await context.close();
}

cli(async () => {
  if (!existsSync(join(dist, "index.html"))) {
    console.error("check-figures: no built site in dist/; run the build first");
    return 2;
  }
  const only = process.argv.slice(2);
  const visits = (only.length ? only : Object.keys(PAGES)).flatMap((path) =>
    WINDOWS.map((window) => ({ path, window })),
  );
  const server = serve();
  const browser = await launch();
  try {
    await Promise.all(
      Array.from({ length: ABREAST }, async () => {
        for (let next = visits.shift(); next; next = visits.shift())
          await visit(browser, server.url.origin, next.path, next.window);
      }),
    );
  } finally {
    await browser.close();
    await server.stop(true);
  }
  for (const problem of problems.sort((a, b) => a.localeCompare(b)))
    console.error(`check-figures: ${problem}`);
  console.log(`check-figures: ${presses} presses, ${problems.length} problems`);
  return problems.length ? 1 : 0;
});
