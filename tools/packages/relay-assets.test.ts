// Scope: the page's own files on their way to a browser: built with the app,
// loaded by the Hub and passed on by the front, each unchanged.
import { Glob } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFront } from "../../packages/front/src/front.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { artifactFiles, buildPackage } from "./build-package.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";

const root = join(import.meta.dirname, "../..");
const types = {
  "favicon.svg": "image/svg+xml; charset=utf-8",
  "license.third-party.txt": "text/plain; charset=utf-8",
  "manrope.ttf": "font/ttf",
  "relay.html": "text/html; charset=utf-8",
  "relay.js": "text/javascript; charset=utf-8",
  "styles.css": "text/css; charset=utf-8",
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

test("the app installs its font, and the licences it comes under", () => {
  expect(artifactFiles("packages/app")).toEqual(
    [...served, "main.js", "package.json"].sort(),
  );
  const licences = readFileSync(join(out, "license.third-party.txt"), "utf8");
  expect(licences).toContain("SIL Open Font License, Version 1.1");
  expect(licences).toContain("Lucide Icons and Contributors");
});

test("the page names only files that come with it", () => {
  const page = readFileSync(join(out, "relay.html"), "utf8");
  const styles = readFileSync(join(out, "styles.css"), "utf8");
  const named = [
    ...page.matchAll(/(?:href|src)="\.\/([^"]+)"/g),
    ...styles.matchAll(/url\("?\.\/([^")]+)"?\)/g),
  ].map(([, name]) => name ?? "");
  expect(named).toContain("manrope.ttf");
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

test("the Hub and the front hand a browser every file unchanged", async () => {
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
        },
      });
      const bytes = Buffer.from(await reply.arrayBuffer());
      expect([name, reply.status, reply.headers.get("content-type")]).toEqual([
        name,
        200,
        type,
      ]);
      expect(bytes.equals(readFileSync(join(out, name)))).toBe(true);
    }
  } finally {
    front.closeAllConnections();
    front.close();
  }
});
