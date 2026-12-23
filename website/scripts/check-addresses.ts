// Checks that every address the live site has answered still answers: each
// line of scripts/addresses.txt is a file of the built site, with its
// Markdown copy when it is a page, and the anchor when it names one. Exit 1
// lists what is gone; exit 2 when there is no build to check.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The addresses a list holds: one per line, comments and blank lines aside. */
export const addressesIn = (list: string): string[] =>
  list
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

/** What is gone from the site at `dist`, one line per address. */
export function missingAddresses(
  addresses: readonly string[],
  dist: string,
): string[] {
  return addresses.flatMap((address) => {
    const [path = "", anchor] = address.split("#");
    const page = path.endsWith("/");
    const file = join(dist, path, page ? "index.html" : "");
    if (!existsSync(file)) return [`${address} (no such page or file)`];
    if (page && !existsSync(join(dist, path, "index.md")))
      return [`${address} (its Markdown copy is gone)`];
    if (anchor && !readFileSync(file, "utf8").includes(`id="${anchor}"`))
      return [`${address} (no such anchor)`];
    return [];
  });
}

if (import.meta.main) {
  const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const dist = here("../dist");
  if (!existsSync(dist)) {
    console.error("check-addresses: no build in website/dist");
    process.exit(2);
  }
  const addresses = addressesIn(readFileSync(here("addresses.txt"), "utf8"));
  const gone = missingAddresses(addresses, dist);
  if (gone.length > 0) {
    console.error(`check-addresses: ${gone.length} address(es) gone`);
    for (const line of gone) console.error(line);
    process.exit(1);
  }
  console.log(`check-addresses: ${addresses.length} addresses answer`);
}
