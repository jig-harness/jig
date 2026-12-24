/** After a build, from website/: bun scripts/check-demo.ts
 * Uses the live dashboard of the built site in Chromium (JIG_CHROMIUM or
 * Chrome on PATH) and presses its controls one by one, on the page and in both
 * frames, at a desktop's and a phone's width. It fails when
 *  - anything but a file of the built site is asked for;
 *  - a press moves the page: its height, scroll position, headline, address
 *    or history;
 *  - an answer, a lifted hold or a merge cannot be asked for;
 *  - a link out of the dashboard does not say that this is sample data;
 *  - the dashboard leaves something in the browser's storage;
 *  - search, `llms.txt` or a search engine would list the demo's own address.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  chromium,
  type BrowserContext,
  type Frame,
  type Locator,
  type Page,
} from "playwright-core";
import "../src/demo/host.ts";
import { cli } from "../../lib/cli.ts";
import { swallow } from "../../plugin/shared/errors.ts";

const dist = join(import.meta.dirname, "../dist");
const CONTROLS = "button, a[href], summary, select, input, textarea";
/** Places that between them hold every kind of control the dashboard has. */
const SECTIONS = ["work", "merge", "inbox", "queue", "health", "account"];
/** Each is one visitor, who also presses all of one frame's controls. */
const VISITS = [
  { path: "/dashboard/", width: 1440, height: 900, frames: 2, uses: 0 },
  { path: "/dashboard/", width: 1440, height: 900, frames: 2, uses: 1 },
  { path: "/dashboard/", width: 390, height: 844, frames: 1, uses: 0 },
  { path: "/dashboard/demo/", width: 390, height: 844, frames: 1, uses: 0 },
] as const;
/** What the site itself remembers for a visitor. */
const OWN_KEYS = new Set(["jig-theme", "jig-motion"]);

/** What a visitor is invited to do. Each takes more than one press, and each
 * must reach the hub, so a confirmation nobody presses fails the check. */
const ACTS = ["work.answer", "work.release", "merge.wish"];
const LEAVES = /^(cancel|close|edit|back)/i;

const asked = new Map<string, string>();
const problems = new Set<string>();
let presses = 0;

function serve() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      const path = join(dist, decodeURIComponent(pathname));
      const file =
        existsSync(path) && statSync(path).isDirectory()
          ? join(path, "index.html")
          : path;
      return existsSync(file)
        ? new Response(Bun.file(file))
        : new Response("missing", { status: 404 });
    },
  });
}

/** Every request of the page, its frames and any worker passes here. */
async function onlyOwnFiles(context: BrowserContext, origin: string) {
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const own = url.origin === origin && request.method() === "GET";
    if (own) return route.continue();
    problems.add(`asked for ${request.method()} ${url.href}`);
    return route.abort();
  });
  context.on("response", (response) => {
    if (response.status() >= 400)
      problems.add(`${response.url()} answered ${response.status()}`);
  });
}

const state = (page: Page) =>
  page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    scroll: scrollY,
    headline: document.querySelector("h1")?.textContent,
    address: location.href,
    history: history.length,
  }));

/** A press of the mouse where the control is. Playwright's own click would
 * scroll the page to reach it, which no press does. */
async function pressWithTheMouse(page: Page, control: Locator) {
  const box = await control.boundingBox({ timeout: 600 });
  if (!box || (await control.isDisabled({ timeout: 600 }))) return false;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  return true;
}

async function press(page: Page, control: Locator): Promise<boolean> {
  const kind = await control.evaluate((element) =>
    element instanceof HTMLInputElement ? element.type : element.localName,
  );
  try {
    if (kind === "select") await control.selectOption({ index: 1 });
    else if (kind === "text" || kind === "search" || kind === "textarea")
      await control.fill("spot", { timeout: 600 });
    else if (!(await pressWithTheMouse(page, control))) return false;
  } catch (error) {
    swallow(error, "the control went with the last press");
    return false;
  }
  presses += 1;
  return true;
}

/** The buttons that can be pressed, by what they say. */
const ableButtons = (inside: Page | Frame) =>
  inside.evaluate(() => {
    const open = document.querySelector("dialog[open]") ?? document;
    return [...open.querySelectorAll("button")]
      .filter((button) => !button.disabled && button.checkVisibility())
      .map((button) => button.textContent.trim());
  });

/** Press what a press brought up, such as the confirmation of a merge, until
 * nothing new asks for one. */
async function followThrough(
  page: Page,
  frame: Frame,
  place: string,
  known: readonly string[],
) {
  const seen = new Set(known);
  for (let step = 0; step < 4; step += 1) {
    // A dialog's button may say the same as the one that opened it.
    const inDialog = await frame.locator("dialog[open]").count();
    const next = (await ableButtons(frame)).findLast(
      (name) => name && (inDialog || !seen.has(name)) && !LEAVES.test(name),
    );
    if (!next) return;
    seen.add(next);
    const button = pressable(frame, inDialog ? "dialog[open] button" : "button")
      .filter({ hasText: next })
      .last();
    await pressAndCompare(page, `${place}, then`, button, true);
    await page.waitForTimeout(120);
  }
}

async function pressAndCompare(
  page: Page,
  place: string,
  control: Locator,
  own: boolean,
) {
  const name = await control
    .evaluate(
      (element) =>
        (element.getAttribute("aria-label") ?? element.textContent).trim(),
      undefined,
      { timeout: 600 },
    )
    .catch(() => "");
  // Bringing the control into view is the visitor's scroll, not the press's.
  // The middle of the frame is clear of the app's bar at the bottom of a phone.
  await control
    .evaluate(
      (element) => element.scrollIntoView({ block: "center" }),
      undefined,
      {
        timeout: 600,
      },
    )
    .then(() => control.scrollIntoViewIfNeeded({ timeout: 600 }))
    .catch((error) => swallow(error, "the control went with the last press"));
  const before = await state(page);
  if (!(await press(page, control))) return;
  await page.waitForTimeout(60);
  const after = await state(page);
  // On its own page the dashboard may keep its places, as the app does.
  for (const key of [
    "height",
    "scroll",
    "headline",
    "address",
    "history",
  ] as const)
    if (before[key] !== after[key] && !(own && key === "history"))
      problems.add(
        `${place}: "${name}" changed the page's ${key} from ${before[key]} to ${after[key]}`,
      );
}

const pressable = (inside: Page | Frame, scope: string) =>
  inside.locator(scope).filter({ visible: true });

async function pressInFrame(
  page: Page,
  frame: Frame,
  where: string,
  own: boolean,
  sections: readonly string[],
) {
  for (const place of sections) {
    const go = async () => {
      await frame.evaluate((hash) => {
        for (const dialog of document.querySelectorAll("dialog"))
          dialog.close();
        location.replace(`#${hash}`);
      }, place);
      await page.waitForTimeout(40);
    };
    await go();
    await page.waitForTimeout(250);
    // Every section starts with the sample team as a visitor finds it.
    await page.evaluate(() => window.jigDemo?.hub.reset());
    await page.waitForTimeout(250);
    const count = Math.min(70, await pressable(frame, CONTROLS).count());
    // From the last to the first: the lists' filters come first, and would
    // take away what the later controls belong to.
    for (let index = count - 1; index >= 0; index -= 1) {
      await go();
      const control = pressable(frame, CONTROLS).nth(index);
      if (!(await control.count())) continue;
      const known = await ableButtons(frame);
      const from = frame.url();
      await pressAndCompare(page, `${where} #${place}`, control, own);
      // A press that opened another place is done: its controls have a turn.
      if (frame.url() === from)
        await followThrough(page, frame, `${where} #${place}`, known);
    }
  }
  await sayOnTheWayOut(page, frame, where);
}

/** The sample team has no links to GitHub or a tracker. If the dashboard gets
 * one of its own, a press on it answers in the frame. */
async function sayOnTheWayOut(page: Page, frame: Frame, where: string) {
  await frame.evaluate(() => {
    const link = document.createElement("a");
    link.href = "https://github.com/";
    link.target = "_blank";
    document.body.append(link);
    link.click();
  });
  const said = await frame.locator(".demo-note").textContent();
  if (!said?.includes("sample data") || page.context().pages().length !== 1)
    problems.add(`${where}: a link out says "${said}"`);
}

function checkUnlisted() {
  const built = (file: string) => readFileSync(join(dist, file), "utf8");
  for (const file of ["search.json", "llms.txt"])
    if (built(file).includes("/dashboard/demo"))
      problems.add(`${file} lists the demo's own address`);
  for (const file of ["index.html", "app/index.html"])
    if (
      !/<meta name="robots" content="noindex"/.test(
        built(`dashboard/demo/${file}`),
      )
    )
      problems.add(`dashboard/demo/${file} lets search engines list it`);
}

async function usePage(
  context: BrowserContext,
  origin: string,
  { path, width, height, frames, uses }: (typeof VISITS)[number],
  half: number,
) {
  const page = await context.newPage();
  const where = `${path} at ${width}`;
  page.on("pageerror", (error) => problems.add(`${where}: ${error.message}`));
  await page.setViewportSize({ width, height });
  await page.goto(origin + path);
  const ready = page.locator("iframe[data-ready]");
  await ready.nth(frames - 1).waitFor({ timeout: 20_000 });
  const own = path !== "/dashboard/";
  await page.evaluate(() => {
    const hub = window.jigDemo?.hub;
    if (!hub) return;
    const { handle } = hub;
    hub.handle = async (text, signal) => {
      const reply = await handle.call(hub, text, signal);
      if (reply.status === 200)
        document.documentElement.dataset.asked += ` ${JSON.parse(text).kind}`;
      return reply;
    };
  });
  const buttons = pressable(page, "[data-demo] button");
  for (let index = 0; index < (await buttons.count()); index += 1)
    await pressAndCompare(page, where, buttons.nth(index), own);
  await ready.nth(frames - 1).waitFor({ timeout: 20_000 });
  // The question, the held change and the ready one, as the page opens them.
  const waiting = await page.evaluate(() => {
    const { question, held, ready } = window.jigDemo?.hub ?? {};
    return [
      `inbox/${encodeURIComponent(question?.inboxId ?? "")}`,
      `work/${encodeURIComponent(held?.workId ?? "")}`,
      `merge/${encodeURIComponent(ready?.workId ?? "")}`,
    ];
  });
  const places = [...SECTIONS, ...waiting].filter(
    (_, index) => index % 2 === half,
  );
  const frame = page.frames()[uses + 1];
  if (!frame) return problems.add(`${where} has no frame ${uses + 1}`);
  await pressInFrame(page, frame, `${where}, frame ${uses + 1}`, own, places);
  const kinds = await page.evaluate(
    () => document.documentElement.dataset.asked ?? "",
  );
  const visitor = `${where}, frame ${uses + 1}`;
  asked.set(visitor, `${asked.get(visitor) ?? ""}${kinds}`);
  const kept = await page.evaluate(async () => ({
    keys: Object.keys(localStorage).concat(Object.keys(sessionStorage)),
    workers: (await navigator.serviceWorker.getRegistrations()).length,
    databases: (await indexedDB.databases()).length,
  }));
  const strange = kept.keys.filter((key) => !OWN_KEYS.has(key));
  if (strange.length || kept.workers || kept.databases)
    problems.add(`${where}: left ${JSON.stringify(kept)} in the browser`);
}

cli(async () => {
  if (!existsSync(join(dist, "dashboard/demo/app/index.html"))) {
    console.error("check-demo: no built demo in dist/; run the build first");
    return 2;
  }
  checkUnlisted();
  const server = serve();
  const origin = server.url.origin;
  const browser = await chromium.launch({
    executablePath:
      process.env.JIG_CHROMIUM ??
      Bun.which("google-chrome") ??
      Bun.which("chromium") ??
      chromium.executablePath(),
  });
  try {
    await Promise.all(
      [0, 1].flatMap((half) =>
        VISITS.map(async (visit) => {
          const context = await browser.newContext();
          await onlyOwnFiles(context, origin);
          await usePage(context, origin, visit, half);
        }),
      ),
    );
    for (const [visitor, kinds] of asked)
      for (const act of ACTS)
        if (!kinds.includes(act))
          problems.add(`${visitor}: no press led to ${act}`);
  } finally {
    await browser.close();
    await server.stop(true);
  }
  for (const problem of problems) console.error(`check-demo: ${problem}`);
  console.log(`check-demo: ${presses} presses, ${problems.size} problems`);
  return problems.size ? 1 : 0;
});
