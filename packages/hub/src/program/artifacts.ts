import { measureFiles, measureProgram } from "@jig/protocol/package-digest";

class RelayDigestError extends Error {}

export const measurePackage = (): string => measureProgram(import.meta.dir);

export function loadRelay(
  directory: string,
  expected: string,
): ReadonlyMap<string, Uint8Array> {
  // Keep the bytes we verified so a later change cannot reach a browser.
  const assets = new Map<string, Uint8Array>();
  const digest = measureFiles(
    directory,
    [
      "favicon.svg",
      "license.third-party.txt",
      "main.js",
      "manrope.ttf",
      "package.json",
      "relay.html",
      "relay.js",
      "styles.css",
    ],
    (name, bytes) => {
      if (name !== "main.js" && name !== "package.json")
        assets.set(`/${name}`, bytes);
    },
  );
  if (digest !== expected)
    throw new RelayDigestError("Relay package digest mismatch");
  return assets;
}
