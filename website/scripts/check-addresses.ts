// Checks that every address the live site has answered still answers: each
// line of scripts/addresses.txt is a file of the built site, with its
// Markdown copy when it is a page, and the anchor in both when it names one.
// A skill's or a Protocol chapter's page that the installable version does not
// have is named, not failed: after a rollback the site shows what is there.
// Exit 1 lists what is gone; exit 2 when there is no build or no list.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli } from "../../lib/cli.ts";
import { installableAt, VERSION_VARIABLE } from "../src/lib/repository.ts";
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

/** Whether an address is a skill, agent or chapter that a version's files at `root` do not have. */
export function notShipped(address: string, root: string): boolean {
  const [, section, name, contract] =
    /^\/(skills|protocol)\/([a-z0-9-]+)\/(skill\/)?/.exec(address) ?? [];
  if (!name) return false;
  const has = (path: string) => existsSync(join(root, "plugin", path));
  if (section === "protocol") return !has(`protocol/data/${name}.json`);
  const readme = has(`skills/${name}/README.md`);
  const skill = has(`skills/${name}/SKILL.md`);
  // A skill's contract has a page of its own beside its README's.
  if (contract) return !(readme && skill);
  return !(readme || skill || has(`agents/${name}.md`));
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
  const version = installableAt(
    fileURLToPath(new URL("../..", import.meta.url)),
    fileURLToPath(
      new URL("../node_modules/.cache/jig-installable", import.meta.url),
    ),
    process.env[VERSION_VARIABLE],
  );
  const absent = version
    ? addresses.filter((address) => notShipped(address, version.root))
    : [];
  if (version && absent.length > 0)
    console.log(`check-addresses: not in ${version.tag}: ${absent.join(" ")}`);
  const shown = addresses.filter((address) => !absent.includes(address));
  const gone = await missingAddresses(shown, dist);
  if (gone.length > 0) {
    console.error(`check-addresses: ${gone.length} address(es) gone`);
    for (const line of gone) console.error(line);
    return 1;
  }
  console.log(`check-addresses: ${shown.length} addresses answer`);
  return 0;
}

if (import.meta.main) cli(main);
