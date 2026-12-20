// Scope: the digest of an installed package, measured by the package itself
// over the bytes it runs. Matches digestFiles in tools/packages/evidence.ts,
// which the release manifest records.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The digest of `files` under `directory`. `read` gets the measured bytes. */
export function measureFiles(
  directory: string,
  files: readonly string[],
  read?: (name: string, bytes: Uint8Array) => void,
): string {
  const hash = createHash("sha256");
  for (const name of files) {
    const bytes = readFileSync(join(directory, name));
    hash.update(
      `${name}\0${createHash("sha256").update(bytes).digest("hex")}\n`,
    );
    read?.(name, bytes);
  }
  return hash.digest("hex");
}

/** The digest of a package of one program and its manifest. */
export const measureProgram = (directory: string): string =>
  measureFiles(directory, ["main.js", "package.json"]);
