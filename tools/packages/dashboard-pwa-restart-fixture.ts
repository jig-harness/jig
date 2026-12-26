// Scope: independent Chromium profiles and replaceable Hub stacks for PWA restart tests.
import { join } from "node:path";
import { chromium } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  browserLaunchOptions,
  type BrowserNavigator,
  changedRelay,
  openRelayStack,
  openServeProxy,
} from "./dashboard-pwa-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";

const ROOT = join(import.meta.dirname, "../..");
/** The resumed page can need several feed responses before taking a release. */
export const AFTER_RESTART_MS = 30_000;

export async function openRelayRestartFixture(
  resources: AsyncDisposableStack,
  {
    mayUpdateWorker = () => true,
    ...proxyOptions
  }: NonNullable<Parameters<typeof openServeProxy>[4]> & {
    mayUpdateWorker?: () => boolean;
  } = {},
) {
  await prepareProtocol();
  const scratch = resources.use(enrollmentScratch({ realTime: true }));
  const relayDir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", relayDir);
  const relay = loadRelay(relayDir, digest);

  let assetsSocket = "";
  let feedSocket = "";
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    mayUpdateWorker,
    undefined,
    proxyOptions,
  );
  resources.defer(() => proxy.close());

  let serving = new AsyncDisposableStack();
  resources.defer(() => serving.disposeAsync());
  const serve = async (build: typeof relay, serviceWorker = true) => {
    await serving.disposeAsync();
    serving = new AsyncDisposableStack();
    const target = serving.use(enrollmentScratch({ realTime: true }));
    const stack = await openRelayStack(
      target,
      proxy.origin,
      build,
      serviceWorker,
    );
    let stopped: Promise<void> | undefined;
    const stopHub = () => (stopped ??= stack.stopHub());
    serving.defer(stopHub);
    serving.defer(() => stack.close());
    assetsSocket = stack.assets.socketPath;
    feedSocket = stack.feed.socketPath;
    return stopHub;
  };
  let stopHub = await serve(relay);

  const context = await chromium.launchPersistentContext(
    join(scratch.directory, "chrome-profile"),
    {
      ...browserLaunchOptions(),
      headless: true,
      viewport: { width: 390, height: 844 },
      timezoneId: "UTC",
      isMobile: true,
      hasTouch: true,
    },
  );
  resources.defer(() => context.close());
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(proxy.origin, { waitUntil: "domcontentloaded" });
  await page.getByText("Live", { exact: true }).waitFor({ timeout: 10_000 });
  await page.waitForFunction(
    () => !!(navigator as unknown as BrowserNavigator).serviceWorker.controller,
    undefined,
    { timeout: 15_000 },
  );
  return {
    origin: proxy.origin,
    page,
    relay,
    stopHub: () => stopHub(),
    async restart(build: typeof relay, serviceWorker = true) {
      stopHub = await serve(build, serviceWorker);
    },
  };
}

type RestartFixture = Awaited<ReturnType<typeof openRelayRestartFixture>>;

export async function openBrokenRelay(fixture: RestartFixture) {
  const { page } = fixture;
  await page.goto("about:blank");
  await fixture.restart(changedRelay(fixture.relay, "const = ;"));
  const [scriptError] = await Promise.all([
    page.waitForEvent("pageerror", { timeout: AFTER_RESTART_MS }),
    page.goto(fixture.origin, { waitUntil: "domcontentloaded" }),
  ]);
  return scriptError;
}
