/** After a build, from website/: bun scripts/check-demo.ts
 * Uses the live dashboard of the built site in Chromium (JIG_CHROMIUM or
 * Chrome on PATH) and presses its controls one by one, on the page and in both
 * frames, at a desktop's and a phone's width. It fails when
 *  - anything but a file of the built site is asked for;
 *  - a press moves the page: its height, scroll position, headline, address
 *    or history;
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
import { cli } from "../../lib/cli.ts";
import { swallow } from "../../plugin/shared/errors.ts";

const dist = join(import.meta.dirname, "../dist");
const CONTROLS = "button, a[href], summary, select, input, textarea";
/** Places that between them hold every kind of control the dashboard has. */
const SECTIONS = ["", "work", "merge", "inbox", "queue", "health", "account"];
/** Each is one visitor, who also presses all of one frame's controls. */
const VISITS = [
  { path: "/dashboard/", width: 1440, height: 900, frames: 2, uses: 0 },
  { path: "/dashboard/", width: 1440, height: 900, frames: 2, uses: 1 },
  { path: "/dashboard/", width: 390, height: 844, frames: 1, uses: 0 },
  { path: "/dashboard/demo/", width: 390, height: 844, frames: 1, uses: 0 },
] as const;
/** What the site itself remembers for a visitor. */
const OWN_KEYS = new Set(["jig-theme", "jig-motion"]);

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

async function pressAndCompare(
  page: Page,
  place: string,
  control: Locator,
  own: boolean,
) {
  const name = await control
    .evaluate((element) =>
      (element.getAttribute("aria-label") ?? element.textContent ?? "").trim(),
    )
    .catch(() => "");
  // Bringing the control into view is the visitor's scroll, not the press's.
  await control.scrollIntoViewIfNeeded({ timeout: 600 }).catch(() => undefined);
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
) {
  const start = frame.url().split("#")[1] ?? "";
  for (const section of SECTIONS) {
    const place = section || start;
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
    const count = Math.min(40, await pressable(frame, CONTROLS).count());
    for (let index = 0; index < count; index += 1) {
      await go();
      const control = pressable(frame, CONTROLS).nth(index);
      if (!(await control.count())) break;
      await pressAndCompare(page, `${where} #${place}`, control, own);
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
) {
  const page = await context.newPage();
  const where = `${path} at ${width}`;
  page.on("pageerror", (error) => problems.add(`${where}: ${error.message}`));
  await page.setViewportSize({ width, height });
  await page.goto(origin + path);
  const ready = page.locator("iframe[data-ready]");
  await ready.nth(frames - 1).waitFor({ timeout: 20_000 });
  const own = path !== "/dashboard/";
  const buttons = pressable(page, "[data-demo] button");
  for (let index = 0; index < (await buttons.count()); index += 1)
    await pressAndCompare(page, where, buttons.nth(index), own);
  await ready.nth(frames - 1).waitFor({ timeout: 20_000 });
  const frame = page.frames()[uses + 1];
  if (!frame) return problems.add(`${where} has no frame ${uses + 1}`);
  await pressInFrame(page, frame, `${where}, frame ${uses + 1}`, own);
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
      VISITS.map(async (visit) => {
        const context = await browser.newContext();
        await onlyOwnFiles(context, origin);
        await usePage(context, origin, visit);
      }),
    );
  } finally {
    await browser.close();
    await server.stop(true);
  }
  for (const problem of problems) console.error(`check-demo: ${problem}`);
  console.log(`check-demo: ${presses} presses, ${problems.size} problems`);
  return problems.size ? 1 : 0;
});
