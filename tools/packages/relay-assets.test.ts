// Scope: the page's own files on their way to a browser: built with the app,
// loaded by the Hub and passed on by the front, each unchanged.
import { Glob } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFront } from "../../packages/front/src/front.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { artifactFiles, buildPackage } from "./build-package.ts";
import { artifactDigest } from "./evidence.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { prepareProtocol } from "./hub-server-install.ts";

const root = join(import.meta.dirname, "../..");
const types = {
  "apple-touch-icon.png": "image/png",
  "favicon.svg": "image/svg+xml; charset=utf-8",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
  "icon-maskable-512.png": "image/png",
  "license.third-party.txt": "text/plain; charset=utf-8",
  "manifest.webmanifest": "application/manifest+json; charset=utf-8",
  "manrope.ttf": "font/ttf",
  "relay.html": "text/html; charset=utf-8",
  "relay.js": "text/javascript; charset=utf-8",
  "styles.css": "text/css; charset=utf-8",
  "sw.js": "text/javascript; charset=utf-8",
};
const served = Object.keys(types);
let out = "";
let digest = "";

beforeAll(async () => {
  await prepareProtocol();
  out = mkdtempSync(join(tmpdir(), "jig-relay-"));
  ({ digest } = await buildPackage(root, "packages/app", out));
}, 120_000);
afterAll(() => rmSync(out, { recursive: true, force: true }));

test("the app installs its font, icons, manifest, worker and licences", () => {
  expect(artifactFiles("packages/app")).toEqual(
    [...served, "main.js", "package.json"].sort(),
  );
  const licences = readFileSync(join(out, "license.third-party.txt"), "utf8");
  expect(licences).toContain("SIL Open Font License, Version 1.1");
  expect(licences).toContain("Lucide Icons and Contributors");
  const manifest = JSON.parse(
    readFileSync(join(out, "manifest.webmanifest"), "utf8"),
  ) as {
    display: string;
    icons: { src: string; sizes: string; purpose: string }[];
  };
  expect(manifest.display).toBe("standalone");
  expect(
    manifest.icons.map((icon) => `${icon.src}:${icon.sizes}:${icon.purpose}`),
  ).toEqual([
    "/icon-192.png:192x192:any",
    "/icon-512.png:512x512:any",
    "/icon-maskable-512.png:512x512:maskable",
  ]);
  const sw = readFileSync(join(out, "sw.js"), "utf8");
  expect(sw).not.toMatch(/^\s*export\b/m);
});

test("the page names only files that come with it", () => {
  const page = readFileSync(join(out, "relay.html"), "utf8");
  const styles = readFileSync(join(out, "styles.css"), "utf8");
  const named = [
    ...page.matchAll(/(?:href|src)="\.\/([^"]+)"/g),
    ...styles.matchAll(/url\("?\.\/([^")]+)"?\)/g),
  ].map(([, name]) => name ?? "");
  expect(named).toContain("manrope.ttf");
  expect(named).toContain("manifest.webmanifest");
  expect(named).toContain("apple-touch-icon.png");
  expect(named.filter((name) => !served.includes(name))).toEqual([]);
});

test("the one stylesheet holds every part it is written in", () => {
  const styles = readFileSync(join(out, "styles.css"), "utf8");
  expect(styles).not.toContain("@import");
  const src = join(root, "packages/app/src");
  for (const file of new Glob("*.css").scanSync(src))
    expect(styles).toContain(
      readFileSync(join(src, file), "utf8").replace(/^@import .*;\n/gm, ""),
    );
});

test("the Hub and the front hand a browser every file unchanged with security headers", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", {
    relay: loadRelay(out, digest),
  });
  const { auth } = hub.listeners;
  if (!auth) throw new TypeError("This Hub serves no page");
  const unix = join(scratch.directory, "front.sock");
  const front = createFront({
    hubUrl: auth.origin,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => front.listen(unix, resolve));
  try {
    for (const [name, type] of Object.entries(types)) {
      const reply = await fetch(`http://localhost/${name}`, {
        unix,
        headers: {
          "X-Forwarded-Host": new URL(ORIGIN).host,
          "Tailscale-User-Login": "alice@example.com",
          "X-Forwarded-For": "192.0.2.7",
        },
      });
      const bytes = Buffer.from(await reply.arrayBuffer());
      expect([name, reply.status, reply.headers.get("content-type")]).toEqual([
        name,
        200,
        type,
      ]);
      expect(bytes.equals(readFileSync(join(out, name)))).toBe(true);
      if (name === "sw.js") {
        expect(reply.headers.get("cache-control")).toBe("no-store");
        expect(reply.headers.get("service-worker-allowed")).toBe("/");
        expect(reply.headers.get("referrer-policy")).toBe("no-referrer");
        expect(reply.headers.get("x-jig-service-worker")).toBeNull();
        expect(reply.headers.get("content-security-policy")).toContain(
          "default-src 'none'; connect-src 'self'",
        );
      } else if (name.endsWith(".png") || name === "favicon.svg") {
        expect(reply.headers.get("cache-control")).toBe(
          "private, max-age=3600",
        );
        expect(reply.headers.get("x-jig-cacheable")).toBe("static");
      } else {
        expect(reply.headers.get("cache-control")).toBe("no-store");
        expect(reply.headers.get("x-jig-cacheable")).toBeNull();
        expect(reply.headers.get("content-security-policy")).toContain(
          "worker-src 'self'",
        );
        expect(reply.headers.get("content-security-policy")).toContain(
          "manifest-src 'self'",
        );
      }
    }
  } finally {
    front.closeAllConnections();
    front.close();
  }
});

test("turning the service worker off on the Hub serves a self-unregistering worker through the front", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", {
    relay: loadRelay(out, digest),
    serviceWorker: false,
  });
  const { auth } = hub.listeners;
  if (!auth) throw new TypeError("This Hub serves no page");
  const unix = join(scratch.directory, "front-off.sock");
  const front = createFront({
    hubUrl: auth.origin,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => front.listen(unix, resolve));
  try {
    const reply = await fetch("http://localhost/sw.js", {
      unix,
      headers: {
        "X-Forwarded-Host": new URL(ORIGIN).host,
        "Tailscale-User-Login": "alice@example.com",
        "X-Forwarded-For": "192.0.2.7",
      },
    });
    expect(reply.status).toBe(200);
    expect(reply.headers.get("x-jig-service-worker")).toBe("off");
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(reply.headers.get("service-worker-allowed")).toBe("/");
    const script = await reply.text();
    expect(script).toContain("unregister");
    expect(script).toContain("caches.delete");
    expect(script).toContain("jig-relay-");
    expect(script).not.toContain("fetch");
    expect(script).not.toContain(".navigate(");
    // The page itself still loads normally with the worker switched off.
    const page = await fetch("http://localhost/", {
      unix,
      headers: {
        "X-Forwarded-Host": new URL(ORIGIN).host,
        "Tailscale-User-Login": "alice@example.com",
        "X-Forwarded-For": "192.0.2.7",
      },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>Jig</title>");
  } finally {
    front.closeAllConnections();
    front.close();
  }
});

test("a newer Hub still loads and serves an older 8-file Relay artifact", async () => {
  const legacyDir = mkdtempSync(join(tmpdir(), "jig-relay-legacy-"));
  try {
    for (const file of [
      "favicon.svg",
      "license.third-party.txt",
      "main.js",
      "manrope.ttf",
      "package.json",
      "relay.html",
      "relay.js",
      "styles.css",
    ]) {
      copyFileSync(join(out, file), join(legacyDir, file));
    }
    const legacyDigest = artifactDigest(legacyDir);
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub", {
      relay: loadRelay(legacyDir, legacyDigest),
    });
    await hub.admin.allowViewer(terms);
    const { auth, feed } = hub.listeners;
    if (!auth || !feed) throw new TypeError("This Hub serves no page");
    const unix = join(scratch.directory, "front-legacy.sock");
    const front = createFront({
      hubUrl: auth.origin,
      dashboardOrigin: ORIGIN,
      secret: FRONT_SECRET,
    });
    const feedUnix = join(scratch.directory, "front-legacy-feed.sock");
    const feedFront = createFront({
      hubUrl: feed.origin,
      dashboardOrigin: ORIGIN,
      secret: FRONT_SECRET,
    });
    await new Promise<void>((resolve) => front.listen(unix, resolve));
    await new Promise<void>((resolve) => feedFront.listen(feedUnix, resolve));
    try {
      const headers = {
        "X-Forwarded-Host": new URL(ORIGIN).host,
        "Tailscale-User-Login": "alice@example.com",
        "X-Forwarded-For": "192.0.2.7",
      };
      const page = await fetch("http://localhost/", { unix, headers });
      expect(page.status).toBe(200);
      const sw = await fetch("http://localhost/sw.js", { unix, headers });
      expect(sw.status).toBe(404);
      const hello = await fetch("http://localhost/feed/hello", {
        unix: feedUnix,
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "viewer.hello",
          v: 1,
          id: "hello-legacy-1",
          payload: { clientKind: "browser", protocolVersions: [1] },
        }),
      });
      expect(hello.status).toBe(200);
      expect(hello.headers.get("x-jig-dashboard-build")).toBe("off");
    } finally {
      front.closeAllConnections();
      front.close();
      feedFront.closeAllConnections();
      feedFront.close();
    }
  } finally {
    rmSync(legacyDir, { recursive: true, force: true });
  }
});

test("viewer.hello names the served dashboard build or off when service workers are disabled", async () => {
  const swText = readFileSync(join(out, "sw.js"), "utf8");
  const expectedBuild = /\bjig-relay-[a-f0-9]{24}\b/.exec(swText)?.[0];
  expect(expectedBuild).toMatch(/^jig-relay-[a-f0-9]{24}$/);
  if (!expectedBuild) throw new Error("Expected relay build name in sw.js");

  for (const [serviceWorker, expected] of [
    [true, expectedBuild],
    [false, "off"],
  ] as const) {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub", {
      relay: loadRelay(out, digest),
      serviceWorker,
    });
    await hub.admin.allowViewer(terms);
    const { feed } = hub.listeners;
    if (!feed) throw new TypeError("This Hub serves no feed");
    const unix = join(
      scratch.directory,
      `front-hello-${String(serviceWorker)}.sock`,
    );
    const front = createFront({
      hubUrl: feed.origin,
      dashboardOrigin: ORIGIN,
      secret: FRONT_SECRET,
    });
    await new Promise<void>((resolve) => front.listen(unix, resolve));
    try {
      const reply = await fetch("http://localhost/feed/hello", {
        unix,
        method: "POST",
        headers: {
          "X-Forwarded-Host": new URL(ORIGIN).host,
          "Tailscale-User-Login": "alice@example.com",
          "X-Forwarded-For": "192.0.2.7",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          kind: "viewer.hello",
          v: 1,
          id: `hello-build-${String(serviceWorker)}`,
          payload: { clientKind: "browser", protocolVersions: [1] },
        }),
      });
      expect(reply.status).toBe(200);
      expect(reply.headers.get("x-jig-dashboard-build")).toBe(expected);
    } finally {
      front.closeAllConnections();
      front.close();
    }
  }
});
