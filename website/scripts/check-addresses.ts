// Checks that every address the live site has answered still answers: each
// line of scripts/addresses.txt is a file of the built site, with its
// Markdown copy when it is a page, and the anchor in both when it names one.
// Exit 1 lists what is gone; exit 2 when there is no build or no list.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli } from "../../lib/cli.ts";
import { parseMarkdown, parsePage } from "./check-links.ts";

/** The addresses a list holds: one per line, comments and blank lines aside. */
export const addressesIn = (list: string): string[] =>
  list
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

/** The anchors the addresses name, by the page they are on. */
export function anchorsIn(
  addresses: readonly string[],
): Map<string, Set<string>> {
  const anchors = new Map<string, Set<string>>();
  for (const address of addresses) {
    const [path = "", id] = address.split("#");
    if (id) anchors.set(path, (anchors.get(path) ?? new Set()).add(id));
  }
  return anchors;
}

const isFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

/** What is wrong with one address of the site at `dist`, or null when it answers. */
async function problemOf(
  address: string,
  dist: string,
): Promise<string | null> {
  const [path = "", anchor] = address.split("#");
  const page = path.endsWith("/");
  const file = join(dist, path, page ? "index.html" : "");
  const copy = join(dist, path, "index.md");
  if (!isFile(file)) return "no such page or file";
  if (page && !isFile(copy)) return "its Markdown copy is gone";
  if (!anchor) return null;
  if (!(await parsePage(readFileSync(file, "utf8"))).ids.has(anchor))
    return "no such anchor";
  if (!(await parseMarkdown(readFileSync(copy, "utf8"))).ids.has(anchor))
    return "no such anchor in its Markdown copy";
  return null;
}

/** What is gone from the site at `dist`, one line per address. */
export async function missingAddresses(
  addresses: readonly string[],
  dist: string,
): Promise<string[]> {
  const gone: string[] = [];
  for (const address of addresses) {
    const problem = await problemOf(address, dist);
    if (problem) gone.push(`${address} (${problem})`);
  }
  return gone;
}

/** The committed list. */
export const listedAddresses = (): string[] =>
  addressesIn(readFileSync(new URL("addresses.txt", import.meta.url), "utf8"));

async function main(): Promise<number> {
  const dist = fileURLToPath(new URL("../dist", import.meta.url));
  const addresses = listedAddresses();
  if (!existsSync(dist) || addresses.length === 0) {
    console.error(
      "check-addresses: no build in website/dist, or an empty list",
    );
    return 2;
  }
  const gone = await missingAddresses(addresses, dist);
  if (gone.length > 0) {
    console.error(`check-addresses: ${gone.length} address(es) gone`);
    for (const line of gone) console.error(line);
    return 1;
  }
  console.log(`check-addresses: ${addresses.length} addresses answer`);
  return 0;
}

if (import.meta.main) cli(main);
