// Scope: a Relay page in Chromium whose requests reach a test Hub as Alice,
// with the feed's long poll cut to a second.
import { chromium, type Page } from "playwright-core";
import { ORIGIN, type TestHub } from "./hub-enrollment-fixture.ts";
import { asAlice } from "./hub-viewer-requests.ts";

export function routeAsAlice(page: Page, hub: Pick<TestHub, "listeners">) {
  return page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const listener = url.pathname.startsWith("/feed/")
      ? hub.listeners.feed
      : hub.listeners.auth;
    const headers = {
      ...(await request.allHeaders()),
      ...asAlice,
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
    const response = await fetch(
      `${listener?.origin}${url.pathname}${url.search}`,
      {
        method: request.method(),
        headers,
        body,
        signal: AbortSignal.timeout(8_000),
      },
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
}

/** Health in Chromium at desktop width, until disposed. */
export async function openHealth(hub: Pick<TestHub, "listeners">) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  await routeAsAlice(page, hub);
  await page.goto(`${ORIGIN}/#health`, {
    waitUntil: "domcontentloaded",
    timeout: 8_000,
  });
  return {
    page,
    async [Symbol.asyncDispose]() {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await browser.close();
    },
  };
}
