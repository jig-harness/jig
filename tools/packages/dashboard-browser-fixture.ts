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
async function prepareForward(
  route: Route,
  hub: Pick<TestHub, "listeners">,
  viewer: Readonly<Record<string, string>> = asAlice,
) {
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
  return {
    url: `${listener?.origin}${url.pathname}${url.search}`,
    init: {
      method: request.method(),
      headers,
      body,
      signal: AbortSignal.timeout(BROWSER_WAIT_MS),
    },
  };
}

export async function forwardAsAlice(
  route: Route,
  hub: Pick<TestHub, "listeners">,
  viewer: Readonly<Record<string, string>> = asAlice,
): Promise<Response> {
  const { url, init } = await prepareForward(route, hub, viewer);
  return await fetch(url, init);
}

const RESTART_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
]);

function errorCode(value: unknown): string | undefined {
  return typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string"
    ? value.code
    : undefined;
}

function isRestartError(cause: unknown): boolean {
  const code =
    errorCode(cause) ??
    (typeof cause === "object" && cause !== null && "cause" in cause
      ? errorCode(cause.cause)
      : undefined);
  return code !== undefined && RESTART_CODES.has(code);
}

/** Tells the routes of open pages when a test restarts their Hub. */
export function hubRestarts() {
  let begun = 0;
  let isRunning = false;
  return {
    async during(restart: () => Promise<void>) {
      begun += 1;
      isRunning = true;
      try {
        await restart();
      } finally {
        isRunning = false;
      }
    },
    /** For a request sent now: whether a restart ran at any time since. */
    sent() {
      const before = isRunning ? begun - 1 : begun;
      return () => begun > before;
    },
  };
}

/** Answer the page's requests as `forwardAsAlice` does. A request that one of
 * these restarts cut off fails in the page, as it does in a person's browser.
 * One that fails at any other time ends the test. */
export function routeAsAlice(
  page: Page,
  hub: Pick<TestHub, "listeners">,
  viewer?: Readonly<Record<string, string>>,
  restarts?: ReturnType<typeof hubRestarts>,
) {
  return page.route(`${ORIGIN}/**`, async (route) => {
    const isCutOff = restarts?.sent();
    const { url, init } = await prepareForward(route, hub, viewer);
    const reply = await fetch(url, init)
      .then(async (response) => ({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      }))
      .catch((cause: unknown) => {
        if (isCutOff?.() && isRestartError(cause)) return undefined;
        throw cause;
      });
    await (reply ? route.fulfill(reply) : route.abort("connectionrefused"));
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
