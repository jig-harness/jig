/** After a build, from website/: bun scripts/check-figures.ts [path…]
 * Presses every control of every figure that explains its parts, in the built
 * site, and measures where the answer shows. It fails when
 *  - on a laptop's window of 1440 by 790, the first figure of a page does not
 *    lie in view with its explanation before anyone scrolls, or a later one
 *    does not fit into the window once scrolled to;
 *  - on 1280 by 720, a control of the first figure or the beginning of its
 *    explanation lies outside the unscrolled window;
 *  - on a phone (390 by 700), a control or an explanation of an opening figure
 *    is out of view before anyone scrolls (a drawing in steps and a part's
 *    named facts may run on below), or an explanation is out of view at the moment its
 *    control can first be pressed on the way down the page;
 *  - on a phone of any size in PHONES, the figure's own explanation lies over
 *    one of its choices, when the page opens or when the choice is scrolled to
 *    the middle of the window; of a form in groups only the first group counts
 *    when the page opens, because the result stays under what is being set;
 *  - on a phone of 390 by 844, a station of the home page's main line lies
 *    outside the unscrolled window, or at 390 by 700 their upper row does not
 *    begin there;
 *  - on a phone 320 pixels wide, a control or Pause button of a figure on the
 *    home page or Overview is cut off at the side;
 *  - a press moves the page: its height, scroll position, headline, address
 *    or history;
 *  - at any size, the browser reports an error, such as something the content
 *    security policy blocks;
 *  - a press does not show the part it names, or, where the reader sets an
 *    issue, not the level, effort and reasons that follow from it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";
import { cli } from "../../lib/cli.ts";
import { choiceOf, type Issue } from "../src/lib/model-choice.ts";
import { dist, launch, serve } from "./built-site.ts";

/** The visitor pages with such figures, and how many each has: a figure that
 * loses its marker would otherwise go unpressed and unnoticed. */
const PAGES: Readonly<Record<string, number>> = {
  "/": 1,
  "/factory/": 2,
  "/factory/why/": 1,
  "/factory/line/": 1,
  "/factory/safeguards/": 1,
  "/factory/unattended/": 2,
  "/factory/architecture/": 3,
  "/security/": 2,
  "/adopt/": 3,
  "/models-and-learning/": 4,
};
/** The pages whose controls are measured at 320 pixels. */
const NARROW = ["/", "/factory/"];
/** The pages that open with a figure a phone shows whole, before scrolling. */
const OPENS_WITH_FIGURE = /^\/factory\//;
const WINDOWS = [
  { name: "laptop", width: 1440, height: 790 },
  { name: "small laptop", width: 1280, height: 720 },
  { name: "phone", width: 390, height: 700 },
] as const;
type Window = (typeof WINDOWS)[number];
/** The phones on which an explanation may not lie over its choices. */
const PHONES = [
  { width: 390, height: 700 },
  { width: 360, height: 640 },
  { width: 390, height: 844 },
] as const;
const FIGURES = "[data-picks], [data-steps], [data-next], [data-choice]";
const CONTROLS = "[data-pick], [data-go], label:has(input)";
/** A heading and the first line under it. */
const BEGINNING = 64;
/** On a phone an explanation up to this tall shows whole, a taller one with
 * this much of its beginning: a heading and five lines. */
const PHONE_BEGINNING = 160;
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
      // The named facts of a map's part stand after what it says.
      const story = said.querySelector(".story") ?? said;
      const part = (e: Element) => {
        const { top, bottom, left, right } = e.getBoundingClientRect();
        return { top, bottom, left, right };
      };
      return {
        figure: part(root),
        control: part(pressed),
        said: part(said),
        story: part(story),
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
          path: location.pathname,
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
  phone({ story, page }: Look, first: boolean): string | undefined {
    if (first && OPENS_WITH_FIGURE.test(page.path) && page.scroll > 0)
      return `a phone reaches it only after scrolling ${page.scroll}px`;
    const { top, bottom } = story;
    const shown =
      first && OPENS_WITH_FIGURE.test(page.path)
        ? bottom
        : top + PHONE_BEGINNING;
    return top < 0 || Math.min(bottom, shown) > 700
      ? `the explanation stands from ${px(top)}px to ${px(bottom)}px, out of view`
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

/** Scrolls down from the top until a thumb can press the control: its middle
 * is in the window and nothing lies over it. False when it never can. */
const reach = (control: Locator) =>
  control.evaluate((e) => {
    const end = document.documentElement.scrollHeight - innerHeight;
    for (let y = 0; y <= end; y += 10) {
      scrollTo({ top: y, behavior: "instant" });
      const { left, right, top, bottom } = e.getBoundingClientRect();
      const hit = document.elementFromPoint(
        (left + right) / 2,
        (top + bottom) / 2,
      );
      if (hit && e.contains(hit)) return true;
    }
    return false;
  });

/** Shows the map a control stands on, where a phone shows one at a time. */
async function turnTo(page: Page, control: Locator) {
  const side = await control.evaluate((e) =>
    e.checkVisibility({ visibilityProperty: true })
      ? undefined
      : e.closest<HTMLElement>("[data-side]")?.dataset.side,
  );
  if (side) await page.locator(`[data-view="${side}"]`).click();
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
  const control = page.locator(FIGURES).nth(figure).locator(CONTROLS).nth(c);
  // The switch between a phone's maps is not there on a wide window.
  if (window.name !== "phone" && (await control.getAttribute("data-view")))
    return [];
  // Reaching a figure further down, or on a phone, is the visitor's scroll.
  if (window.name === "phone") {
    await turnTo(page, control);
    if (!(await reach(control)))
      return [`control ${c + 1} cannot be pressed at any scroll position`];
  } else if (!first)
    await control.evaluate((e) =>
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

/** Whether a choice lies under its figure's explanation, with the page at its
 * top or with the choice in the middle of the window. Of a form in groups only
 * the first group is asked about at the top. */
const isUnder = (choice: Locator, middle: boolean) =>
  choice.evaluate(
    (e, [figures, atMiddle]) => {
      const root = e.closest(figures);
      let said = root?.querySelector(".stack > .now, .results ol");
      // All that moves with the text: the largest part without the choice.
      while (said?.parentElement && !said.parentElement.contains(e))
        said = said.parentElement;
      if (!said) return false;
      scrollTo({ top: 0, behavior: "instant" });
      if (atMiddle) e.scrollIntoView({ block: "center", behavior: "instant" });
      const group = root?.querySelector("fieldset") ?? root;
      if (!atMiddle && !group?.contains(e)) return false;
      const [a, b] = [e.getBoundingClientRect(), said.getBoundingClientRect()];
      const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const tall =
        Math.min(a.bottom, b.bottom, innerHeight) - Math.max(a.top, b.top, 0);
      return wide > 1 && tall > 1;
    },
    [FIGURES, middle] as const,
  );

/** The choices a phone hides under the explanation of their own figure. */
async function covered(page: Page): Promise<string[]> {
  const found: string[] = [];
  for (const choice of await page.locator(FIGURES).locator(CONTROLS).all()) {
    await turnTo(page, choice);
    if (!(await choice.isVisible())) continue;
    const label =
      (await choice.getAttribute("aria-label")) ?? (await choice.textContent());
    if (await isUnder(choice, false))
      found.push(`"${label}" lies under its explanation when the page opens`);
    if (await isUnder(choice, true))
      found.push(`"${label}" lies under its explanation when scrolled to`);
  }
  await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
  return found;
}

/** The stations of the home page's main line that the first screen lacks. */
const missing = (page: Page) =>
  page.evaluate(() => {
    const whole = innerHeight > 700;
    return ["issue", "build", "check", "review", "merge"].filter((id) => {
      const at = document
        .querySelector(`[data-go="${id}"]`)
        ?.getBoundingClientRect();
      if (!at) return true;
      if (whole) return at.bottom > innerHeight;
      // The upper row begins with its signs, a quarter down each station.
      const upper = id === "build" || id === "review";
      return upper && at.top + at.height / 4 > innerHeight;
    });
  });

/** The controls and Pause buttons that a side of the window or their figure's
 * frame cuts off. */
const cutOff = (page: Page) =>
  page.evaluate(
    ([figures, controls]) =>
      [...document.querySelectorAll(figures)].flatMap((figure) => {
        const frame = figure.matches(".board")
          ? figure.getBoundingClientRect()
          : { left: 0, right: innerWidth };
        return [
          ...figure.querySelectorAll<HTMLElement>(
            `${controls}, [data-motion-switch], [data-run]`,
          ),
        ]
          .filter((e) => {
            const { left, right } = e.getBoundingClientRect();
            return (
              right > left && (left < frame.left - 1 || right > frame.right + 1)
            );
          })
          .map((e) => e.getAttribute("aria-label") ?? e.textContent.trim());
      }),
    [FIGURES, CONTROLS] as const,
  );

/** Every phone in PHONES, and where NARROW says so the narrowest, then back to the window the visit
 * has. */
async function checkPhones(page: Page, path: string) {
  const window = page.viewportSize();
  if (NARROW.includes(path)) {
    await page.setViewportSize({ width: 320, height: 640 });
    for (const name of await cutOff(page))
      problems.push(`${path} at 320x640, "${name}" is cut off at the side`);
  }
  for (const phone of PHONES) {
    await page.setViewportSize(phone);
    if (path === "/" && phone.width === 390)
      for (const id of await missing(page))
        problems.push(
          `${path} at ${phone.width}x${phone.height}, the station "${id}" is not on the first screen`,
        );
    for (const what of await covered(page))
      problems.push(`${path} at ${phone.width}x${phone.height}, ${what}`);
  }
  if (window) await page.setViewportSize(window);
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
  page.on("console", (message) => {
    if (message.type() === "error")
      problems.push(`${path} at ${width}: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`${path}: ${error.message}`));
  await page.goto(origin + path);
  await page.evaluate(() => document.fonts.ready);
  if (window.name === "phone") await checkPhones(page, path);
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
