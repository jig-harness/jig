// Checks that the pages about installing and using Jig describe the version
// the site's install command gives, not the one in development: none of them
// may name the standalone harness, or a command only it has, while the
// installable version's plugin does not start one. The claims on Security,
// Safeguards, and Models and learning must also have been read against that
// version. A build that describes the checkout has no such version and passes.
// Exit 1 says what is wrong; exit 2 when there is no build, or no such page in
// it. A folder as the only argument is checked in place of this website.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Nodes } from "hast";
import rehypeParse from "rehype-parse";
import { unified } from "unified";
import { cli } from "../../lib/cli.ts";
import { installableAt, VERSION_VARIABLE } from "../src/lib/repository.ts";
import { READ_AT } from "../src/lib/security.ts";
import { pageFiles, routeOf } from "./markdown-twins.ts";

/** The parts of the site a reader follows to install, configure and use Jig. */
const USER_PAGES =
  /^\/(?:(?:adopt|skills|modules|protocol|features|dashboard)\/|docs\/(?:how-it-works\/)?$|$)/;

/** What a plugin that needs the harness starts it with. */
const LAUNCHER = "plugin/runtime/standalone-harness.ts";

const HARNESS = /standalone harness/i;
/** The command only the harness has, `jig skill <name>`, as code: prose also speaks of the `jig` skill. */
const HARNESS_COMMAND = /(?:^|\s)jig skill [a-z]/;

const parser = unified().use(rehypeParse);

/** A page's text as a reader sees it, and the text of each code element in it. */
function readable(html: string): { text: string; code: string[] } {
  const code: string[] = [];
  const textOf = (node: Nodes): string => {
    if (node.type === "text") return node.value;
    if (!("children" in node)) return "";
    const tag = node.type === "element" ? node.tagName : "";
    if (tag === "br") return " ";
    if (tag === "script" || tag === "style") return "";
    const text = node.children.map(textOf).join("").replace(/\s+/g, " ");
    if (tag === "code") code.push(text);
    return text;
  };
  return { text: textOf(parser.parse(html)), code };
}

function asksForHarness(html: string): boolean {
  const { text, code } = readable(html);
  return HARNESS.test(text) || code.some((c) => HARNESS_COMMAND.test(c));
}

/** The routes among `routes` that a user of Jig follows. */
export const userPages = (routes: Iterable<string>): string[] =>
  [...routes].filter((route) => USER_PAGES.test(route));

/** The user pages, by route, that ask for the standalone harness. */
export const pagesAhead = (pages: ReadonlyMap<string, string>): string[] =>
  userPages(pages.keys())
    .filter((route) => asksForHarness(pages.get(route) ?? ""))
    .sort((a, b) => a.localeCompare(b));

/** What keeps a build that describes `tag` from being published, a line each; empty when nothing does. */
export function problems(
  tag: string,
  startsHarness: boolean,
  pages: ReadonlyMap<string, string>,
  readAt: readonly string[] = READ_AT,
): string[] {
  const ahead = startsHarness ? [] : pagesAhead(pages);
  return [
    ...(readAt.includes(tag)
      ? []
      : [
          `check-version: nobody has read Security, Safeguards, and Models and learning against ${tag}. Read these pages against it, correct them, and add it to READ_AT in website/src/lib/security.ts`,
        ]),
    ...(ahead.length === 0
      ? []
      : [
          `check-version: ${ahead.length} page(s) ask for the standalone harness, which ${tag}, the version people can install, does not use`,
          ...ahead,
        ]),
  ];
}

function main(
  website = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)),
): number {
  const dist = join(website, "dist");
  const pages = new Map(
    (existsSync(dist) ? pageFiles(dist) : []).map((file) => [
      routeOf(file, dist),
      readFileSync(file, "utf8"),
    ]),
  );
  if (userPages(pages.keys()).length === 0) {
    console.error("check-version: no build in website/dist");
    return 2;
  }
  const version = installableAt(
    join(website, ".."),
    join(website, "node_modules/.cache/jig-installable"),
    process.env[VERSION_VARIABLE],
  );
  if (!version) {
    console.log("check-version: the user's pages describe the checkout");
    return 0;
  }
  const { tag, root } = version;
  const found = problems(tag, existsSync(join(root, LAUNCHER)), pages);
  if (found.length > 0) {
    for (const line of found) console.error(line);
    return 1;
  }
  console.log(`check-version: the user's pages describe ${tag}`);
  return 0;
}

if (import.meta.main) cli(() => main());
