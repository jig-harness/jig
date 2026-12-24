// Checks the built site against its content security policy (worker/headers.ts):
// every script written into a page is one the policy names by its hash, every
// hash named is in use, and no page has a handler in an attribute, which the
// policy would block. Without it a changed script would stop in readers'
// browsers and nowhere else. Exit 1 lists what to change; exit 2 when there is
// no build to check.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../../lib/cli.ts";
import { INLINE_SCRIPTS } from "../worker/headers.ts";

/** A script that only holds data runs nothing. */
const DATA = new Set(["application/json", "application/ld+json"]);

interface Inline {
  /** The hashes of the scripts written into the page. */
  hashes: string[];
  /** The handlers its elements carry in attributes. */
  handlers: string[];
}

/** What a page runs that is written into it. */
export async function inlineIn(html: string): Promise<Inline> {
  const found: Inline = { hashes: [], handlers: [] };
  let text = "";
  await new HTMLRewriter()
    .on("*", {
      element(element) {
        for (const [name] of element.attributes)
          if (/^on/i.test(name))
            found.handlers.push(`<${element.tagName} ${name}>`);
      },
    })
    .on("script", {
      element(element) {
        if (element.hasAttribute("src")) return;
        if (DATA.has(element.getAttribute("type") ?? "")) return;
        text = "";
        element.onEndTag(() => {
          const hash = new Bun.CryptoHasher("sha256").update(text);
          found.hashes.push(`sha256-${hash.digest("base64")}`);
        });
      },
      text(chunk) {
        text += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  return found;
}

/** Every HTML file of the built site, with what it runs. */
const pagesIn = (dist: string) =>
  Promise.all(
    [...new Bun.Glob("**/*.html").scanSync(dist)].sort().map(async (file) => ({
      file,
      ...(await inlineIn(readFileSync(join(dist, file), "utf8"))),
    })),
  );

/** Where the pages and the policy's list of scripts disagree. */
export function disagreements(
  pages: readonly (Inline & { file: string })[],
  listed: readonly string[],
): string[] {
  const used = Map.groupBy(
    pages.flatMap(({ file, hashes }) => hashes.map((hash) => ({ file, hash }))),
    ({ hash }) => hash,
  );
  return [
    ...[...used]
      .filter(([hash]) => !listed.includes(hash))
      .map(
        ([hash, at]) =>
          `the policy does not name a script of ${at[0]?.file} (${at.length} pages): ${hash}`,
      ),
    ...listed
      .filter((hash) => !used.has(hash))
      .map((hash) => `no page has the script ${hash}`),
    ...pages.flatMap(({ file, handlers }) =>
      handlers.map((h) => `${file} has a handler the policy blocks: ${h}`),
    ),
  ];
}

if (import.meta.main)
  cli(async () => {
    const dist = join(import.meta.dirname, "../dist");
    if (!existsSync(join(dist, "index.html"))) {
      console.error(
        "check-policy: no built site in dist/; run the build first",
      );
      return 2;
    }
    const pages = await pagesIn(dist);
    const problems = disagreements(pages, INLINE_SCRIPTS);
    for (const problem of problems) console.error(`check-policy: ${problem}`);
    console.log(
      `check-policy: ${pages.length} pages, ${problems.length} problems`,
    );
    return problems.length ? 1 : 0;
  });
