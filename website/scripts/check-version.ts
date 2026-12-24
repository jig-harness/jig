// Checks that the pages about installing and using Jig describe the version
// the site's install command gives, not the one in development: none of them
// may name the standalone harness, or a command only it has, while the
// installable version's plugin does not start one. Exit 1 lists the pages that
// do; exit 2 when there is no build, or no such page in it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli } from "../../lib/cli.ts";
import { installableAt, VERSION_VARIABLE } from "../src/lib/repository.ts";
import { pageFiles, routeOf } from "./markdown-twins.ts";

/** The parts of the site a reader follows to install, configure and use Jig. */
const USER_PAGES =
  /^\/(?:(?:adopt|skills|modules|protocol|features|dashboard)\/|docs\/$|$)/;

/** What a plugin that needs the harness starts it with. */
const LAUNCHER = "plugin/runtime/standalone-harness.ts";

const HARNESS = /standalone harness/i;
/** The command only the harness has, `jig skill <name>`, as code: prose also speaks of the `jig` skill. */
const HARNESS_COMMAND = /(?:^|\s)jig skill [a-z]/;

/** A page's text as a reader sees it, on one line. */
const textOf = (html: string): string =>
  html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ");

const asksForHarness = (html: string): boolean =>
  HARNESS.test(textOf(html)) ||
  [...html.matchAll(/<code\b[^>]*>([\s\S]*?)<\/code>/g)].some(([, code]) =>
    HARNESS_COMMAND.test(textOf(code ?? "")),
  );

/** The routes among `routes` that a user of Jig follows. */
export const userPages = (routes: Iterable<string>): string[] =>
  [...routes].filter((route) => USER_PAGES.test(route));

/** The user pages, by route, that ask for the standalone harness. */
export const pagesAhead = (pages: ReadonlyMap<string, string>): string[] =>
  userPages(pages.keys())
    .filter((route) => asksForHarness(pages.get(route) ?? ""))
    .sort((a, b) => a.localeCompare(b));

function main(): number {
  const website = fileURLToPath(new URL("..", import.meta.url));
  const dist = join(website, "dist");
  const pages = new Map(
    (existsSync(dist) ? pageFiles(dist) : []).map((file) => [
      routeOf(file),
      readFileSync(file, "utf8"),
    ]),
  );
  if (userPages(pages.keys()).length === 0) {
    console.error("check-version: no build in website/dist");
    return 2;
  }
  const { tag, root } = installableAt(
    join(website, ".."),
    join(website, "node_modules/.cache/jig-installable"),
    process.env[VERSION_VARIABLE],
  );
  const ahead = existsSync(join(root, LAUNCHER)) ? [] : pagesAhead(pages);
  if (ahead.length > 0) {
    console.error(
      `check-version: ${ahead.length} page(s) ask for the standalone harness, which ${tag}, the version people can install, does not use`,
    );
    for (const route of ahead) console.error(route);
    return 1;
  }
  console.log(`check-version: the user's pages describe ${tag}`);
  return 0;
}

if (import.meta.main) cli(main);
