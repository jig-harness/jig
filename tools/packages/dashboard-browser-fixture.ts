// Scope: a Relay page in Chromium whose requests reach a test Hub as Alice,
// with the feed's long poll cut to a second.
import { existsSync } from "node:fs";
import { chromium, type Page, type Route } from "playwright-core";
import { ORIGIN, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice } from "./hub-viewer-requests.ts";

const BROWSER_WAIT_MS = 25_000;

export function launchOptions() {
  const configured =
    process.env.JIG_TEST_CHROMIUM ??
    process.env.JIG_CHROMIUM ??
    Bun.which("google-chrome") ??
    Bun.which("chromium");
  if (configured && existsSync(configured))
    return { executablePath: configured, headless: true };
  if (existsSync("/opt/google/chrome/chrome"))
    return { channel: "chrome", headless: true };
  return { executablePath: chromium.executablePath(), headless: true };
}

/** Send the page's request to the Hub as Alice, or as who these headers name,
 * and return the Hub's reply. */
export async function forwardAsAlice(
  route: Route,
  hub: Pick<TestHub, "listeners">,
  viewer: Readonly<Record<string, string>> = asAlice,
): Promise<Response> {
  const request = route.request();
  const url = new URL(request.url());
  const listener = url.pathname.startsWith("/feed/")
    ? hub.listeners.feed
    : hub.listeners.auth;
  const headers = {
    ...(await request.allHeaders()),
    ...viewer,
    host: url.host,
  };
  const payload = request.postData();
  const body =
    url.pathname === "/feed/changes" && payload
      ? JSON.stringify({
          ...JSON.parse(payload),
          payload: { ...JSON.parse(payload).payload, waitMs: 1_000 },
        })
      : (payload ?? undefined);
  return await fetch(`${listener?.origin}${url.pathname}${url.search}`, {
    method: request.method(),
    headers,
    body,
    signal: AbortSignal.timeout(BROWSER_WAIT_MS),
  });
}

export function routeAsAlice(
  page: Page,
  hub: Pick<TestHub, "listeners">,
  viewer?: Readonly<Record<string, string>>,
) {
  return page.route(`${ORIGIN}/**`, async (route) => {
    const response = await forwardAsAlice(route, hub, viewer);
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
}

/** Runs one named part of opening Health; a test passes one to time it. */
type Part = <T>(name: string, run: () => Promise<T>) => Promise<T>;

/** Health in Chromium at desktop width, until disposed. */
export async function openHealth(
  hub: Pick<TestHub, "listeners">,
  part: Part = (_name, run) => run(),
) {
  const launching = chromium.launch(launchOptions());
  const browser = await part("launch Chromium", () => launching).catch(
    (cause: unknown) => {
      // A launch that ends after its caller gave up is closed when it ends.
      launching.then((late) => late.close()).catch(() => undefined);
      throw cause;
    },
  );
  const page = await part("load Health", async () => {
    const opened = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    await routeAsAlice(opened, hub);
    await opened.goto(`${ORIGIN}/#health`, {
      waitUntil: "domcontentloaded",
      timeout: BROWSER_WAIT_MS,
    });
    return opened;
  }).catch(async (cause: unknown) => {
    await browser.close().catch(() => undefined);
    throw cause;
  });
  return {
    page,
    async [Symbol.asyncDispose]() {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await browser.close();
    },
  };
}
