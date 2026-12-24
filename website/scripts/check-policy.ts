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

export interface Inline {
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

if (import.meta.main)
  cli(async () => {
    const dist = join(import.meta.dirname, "../dist");
    if (!existsSync(join(dist, "index.html"))) {
      console.error(
        "check-policy: no built site in dist/; run the build first",
      );
      return 2;
    }
    const problems = new Set<string>();
    /** Each script's hash, with the pages that have it. */
    const used = new Map<string, string[]>();
    let pages = 0;
    for (const file of new Bun.Glob("**/*.html").scanSync(dist)) {
      pages += 1;
      const { hashes, handlers } = await inlineIn(
        readFileSync(join(dist, file), "utf8"),
      );
      for (const hash of hashes)
        used.set(hash, [...(used.get(hash) ?? []), file]);
      for (const handler of handlers)
        problems.add(`${file} has a handler the policy blocks: ${handler}`);
    }
    for (const [hash, files] of used)
      if (!INLINE_SCRIPTS.includes(hash))
        problems.add(
          `the policy does not name a script of ${files[0]} (${files.length} pages): ${hash}`,
        );
    for (const hash of INLINE_SCRIPTS)
      if (!used.has(hash)) problems.add(`no page has the script ${hash}`);
    for (const problem of problems) console.error(`check-policy: ${problem}`);
    console.log(`check-policy: ${pages} pages, ${problems.size} problems`);
    return problems.size ? 1 : 0;
  });
