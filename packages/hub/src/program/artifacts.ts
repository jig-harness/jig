import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

class RelayDigestError extends Error {}

// Match tools/packages/evidence.ts's digestFiles over the installed files.
// Keep the bytes we verified so a later change cannot reach a browser.
function measure(
  directory: string,
  files: string[],
  assets?: Map<string, Uint8Array>,
) {
  const hash = createHash("sha256");
  for (const name of files) {
    const bytes = readFileSync(join(directory, name));
    hash.update(
      `${name}\0${createHash("sha256").update(bytes).digest("hex")}\n`,
    );
    if (name !== "main.js" && name !== "package.json")
      assets?.set(`/${name}`, bytes);
  }
  return hash.digest("hex");
}

export function measurePackage(): string {
  return measure(import.meta.dir, ["main.js", "package.json"]);
}

export function loadRelay(
  directory: string,
  expected: string,
): ReadonlyMap<string, Uint8Array> {
  const assets = new Map<string, Uint8Array>();
  const digest = measure(
    directory,
    ["main.js", "package.json", "relay.html", "relay.js", "styles.css"],
    assets,
  );
  if (digest !== expected)
    throw new RelayDigestError("Relay package digest mismatch");
  return assets;
}
