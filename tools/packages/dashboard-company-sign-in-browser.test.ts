// Scope: signing in with the company, as a person does it on a phone and on a
// laptop: a real browser over HTTPS, the page with its service worker, the
// front behind a stand-in for Tailscale Serve, a whole Hub, and a provider that
// keeps the rules of the code flow. Only a browser says whether the cookies,
// the redirects between two sites and the page work together.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type BrowserContextOptions, chromium, devices } from "playwright-core";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  ORIGIN,
  type Scratch,
} from "./hub-enrollment-fixture.ts";
import {
  ISSUER,
  type SignInProvider,
  signInProvider,
} from "./hub-oidc-sign-in-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { openWork } from "./hub-work-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const HUB_HOST = new URL(ORIGIN).host;
const DEVICES: Record<string, BrowserContextOptions> = {
  phone: devices["Pixel 7"] ?? {},
  laptop: { viewport: { width: 1440, height: 900 } },
};

function makeCertificate(directory: string) {
  const [key, cert] = [join(directory, "tls.key"), join(directory, "tls.crt")];
  const command =
    "openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=test";
  const run = Bun.spawnSync(
    [...command.split(" "), "-keyout", key, "-out", cert],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(run, 0, "openssl req");
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

/** Two sites at one address: the provider, where the person has signed in
 * already, and Tailscale Serve, which names whoever is at the device. */
async function openSites(
  scratch: Scratch,
  provider: SignInProvider,
  frontSocket: string,
) {
  const state = { person: "alice@example.com", providerAsked: 0 };
  const server = createServer(
    makeCertificate(scratch.directory),
    (incoming, reply) => {
      const { host = "" } = incoming.headers;
      if (host === new URL(ISSUER).host) {
        state.providerAsked += 1;
        const back = provider.agree(`${ISSUER}${incoming.url}`);
        reply.writeHead(302, { Location: `${ORIGIN}${back}` }).end();
        return;
      }
      const outgoing = request(
        {
          socketPath: frontSocket,
          path: incoming.url,
          method: incoming.method,
          headers: {
            ...incoming.headers,
            host: "localhost",
            "x-forwarded-host": host,
            "tailscale-user-login": state.person,
            "x-forwarded-for": "192.0.2.7",
          },
        },
        (answered) => {
          reply.writeHead(answered.statusCode ?? 502, answered.headers);
          answered.pipe(reply);
        },
      );
      outgoing.on("error", () => reply.destroy());
      reply.on("close", () => outgoing.destroy());
      incoming.pipe(outgoing);
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return Object.assign(state, {
    port: (server.address() as AddressInfo).port,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  });
}

test("a phone and a laptop sign in with the company, and out again", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const built = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", built);
  const provider = await signInProvider();
  const at = (name: string) => join(scratch.directory, name);
  await using hub = await openWork(scratch, {
    relay: loadRelay(built, digest),
    oidc: provider.oidc,
    authSocket: at("auth.sock"),
  });
  await hub.admin.allowViewer(terms);
  const front = createFront({
    hubUrl: hub.listeners.feed.origin,
    hubAuthSocketPath: at("auth.sock"),
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((done) => front.listen(at("front.sock"), done));
  using sites = await openSites(scratch, provider, at("front.sock"));
  const address = `127.0.0.1:${sites.port}`;
  const browser = await chromium.launch({
    ...launchOptions(),
    args: [
      `--host-resolver-rules=MAP ${HUB_HOST}:443 ${address},MAP ${new URL(ISSUER).host}:443 ${address}`,
      "--ignore-certificate-errors",
    ],
  });
  try {
    for (const [name, device] of Object.entries(DEVICES)) {
      const context = await browser.newContext({
        ...device,
        ignoreHTTPSErrors: true,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      const session = async () =>
        (await context.cookies(ORIGIN)).map((cookie) => cookie.name);
      const card = page.locator(".account-card");
      const live = page.getByText("Live", { exact: true }).first();
      const signIn = page.getByRole("link", {
        name: "Sign in with your company",
      });
      const picture = async (what: string) => {
        const directory = process.env.JIG_TEST_PICTURES;
        if (directory)
          await page.screenshot({
            path: join(directory, `${name}-${what}.png`),
          });
      };
      // The owner opens the page as always, and nothing signs them in.
      sites.person = "alice@example.com";
      await page.goto(`${ORIGIN}/#account`);
      await card.getByText("alice@example.com").waitFor();
      expect(await session()).toEqual([]);
      await signIn.waitFor();
      await picture("gateway");

      await signIn.click();
      await card.getByText("Organization SSO").waitFor({ state: "attached" });
      expect(new URL(page.url()).hash).toBe("#account");
      expect(await session()).toEqual(["__Host-jig_session"]);
      expect(await signIn.isVisible()).toBe(false);
      // It holds over a reload, which the service worker answers.
      await page.reload();
      await card.getByText("Organization SSO").waitFor({ state: "attached" });

      const more = card.getByRole("button", { name: "Session and access" });
      if (await more.isVisible()) await more.click();
      await picture("company");
      await card.getByRole("button", { name: "Sign out" }).click();
      await card.getByText("alice@example.com").waitFor();
      expect(await session()).toEqual([]);

      // Somebody the front's own grants do not know has this way in.
      sites.person = "eve@example.com";
      await page.goto(`${ORIGIN}/?eve#work`);
      await signIn.waitFor();
      await picture("nobody");
      await signIn.click();
      await live.waitFor();
      await picture("work");
      expect(new URL(page.url()).hash).toStartWith("#work");

      // The person's work leaves the page also when their notices go on.
      await page.evaluate(`
        location.hash = "#account";
        PushManager.prototype.getSubscription = () =>
          Promise.reject(new Error("The browser does not answer"));
      `);
      await card.getByText("Organization SSO").waitFor({ state: "attached" });
      if (await more.isVisible()) await more.click();
      await card.getByRole("button", { name: "Sign out" }).click();
      await page.getByText("Notices could not be ended").first().waitFor();
      expect(await session()).toEqual([]);
      await card.getByText("Organization SSO").waitFor({ state: "detached" });
      await picture("notices");
      await signIn.click();
      await live.waitFor();

      // The Hub ends the session, and the owner's browser can leave it.
      sites.person = "alice@example.com";
      await hub.admin.revokeViewer({
        viewer: provider.name(),
        actor: "operator",
      });
      // Its long poll notices by itself, about ten seconds later.
      await page.reload();
      const other = page.getByRole("button", {
        name: "Use the access gateway instead",
      });
      await other.waitFor();
      await picture("ended");
      await other.click();
      await live.waitFor();
      expect(await session()).toEqual([]);
      await hub.admin.allowViewer({
        ...terms,
        viewer: provider.name(),
        capabilities: ["work.read"],
      });
      await context.close();
    }
    expect(sites.providerAsked).toBe(6);
    expect(provider.failures).toEqual([]);
  } finally {
    await browser.close();
    front.closeAllConnections();
    front.close();
  }
}, 120_000);
