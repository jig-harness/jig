import { existsSync } from "node:fs";
import { join } from "node:path";
import { measureFiles, measureProgram } from "@jig/protocol/package-digest";

class RelayDigestError extends Error {}

const CURRENT_FILES = [
  "apple-touch-icon.png",
  "favicon.svg",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
  "license.third-party.txt",
  "main.js",
  "manifest.webmanifest",
  "manrope.ttf",
  "package.json",
  "relay.html",
  "relay.js",
  "styles.css",
  "sw.js",
] as const;

const LEGACY_FILES = [
  "favicon.svg",
  "license.third-party.txt",
  "main.js",
  "manrope.ttf",
  "package.json",
  "relay.html",
  "relay.js",
  "styles.css",
] as const;

export const measurePackage = (): string => measureProgram(import.meta.dir);

export function loadRelay(
  directory: string,
  expected: string,
): ReadonlyMap<string, Uint8Array> {
  // Keep the bytes we verified so a later change cannot reach a browser.
  // Support both the current PWA shell artifact and the pre-PWA 8-file shape
  // so an older app package stays loadable under a newer Hub release.
  const files = existsSync(join(directory, "manifest.webmanifest"))
    ? CURRENT_FILES
    : LEGACY_FILES;
  const assets = new Map<string, Uint8Array>();
  const digest = measureFiles(directory, files, (name, bytes) => {
    if (name !== "main.js" && name !== "package.json")
      assets.set(`/${name}`, bytes);
  });
  if (digest !== expected)
    throw new RelayDigestError("Relay package digest mismatch");
  return assets;
}
