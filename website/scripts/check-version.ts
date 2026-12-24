// Checks that the pages about installing and using Jig describe the version
// the site's install command gives, not the one in development: none of them
// may ask for the standalone harness while the installable version does not
// know it. Exit 1 lists the pages that do; exit 2 when there is no build.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli } from "../../lib/cli.ts";
import { installableAt, VERSION_VARIABLE } from "../src/lib/repository.ts";
import { pageFiles, routeOf } from "./markdown-twins.ts";

/** The parts of the site a reader follows to install, configure and use Jig. */
const USER_PAGES =
  /^\/(?:adopt|skills|modules|protocol|features|dashboard)\/|^\/$/;

const HARNESS = /standalone\s+harness/i;

/** The user pages, by route, that ask for a harness the version does not know. */
export function pagesAhead(
  pages: ReadonlyMap<string, string>,
  installedGuide: string,
): string[] {
  if (HARNESS.test(installedGuide)) return [];
  return [...pages]
    .filter(([route, html]) => USER_PAGES.test(route) && HARNESS.test(html))
    .map(([route]) => route)
    .sort();
}

function main(): number {
  const website = fileURLToPath(new URL("..", import.meta.url));
  const dist = join(website, "dist");
  if (!existsSync(dist)) {
    console.error("check-version: no build in website/dist");
    return 2;
  }
  const { tag, root } = installableAt(
    join(website, ".."),
    join(website, "node_modules/.cache/jig-installable"),
    process.env[VERSION_VARIABLE],
  );
  const pages = new Map(
    pageFiles(dist).map((file) => [routeOf(file), readFileSync(file, "utf8")]),
  );
  const ahead = pagesAhead(
    pages,
    readFileSync(join(root, "plugin/README.md"), "utf8"),
  );
  if (ahead.length > 0) {
    console.error(
      `check-version: ${ahead.length} page(s) ask for the standalone harness, which ${tag}, the version people can install, does not have`,
    );
    for (const route of ahead) console.error(route);
    return 1;
  }
  console.log(`check-version: the user's pages describe ${tag}`);
  return 0;
}

if (import.meta.main) cli(main);
