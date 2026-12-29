import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { markdownOptions } from "./markdown-options.ts";

const root = join(import.meta.dir, "../../..");

/** The site's own Markdown options, as `md` in markdown.ts uses them. */
async function md(source: string): Promise<string> {
  const options = markdownOptions({ root });
  const renderer = await options.processor.createRenderer(options);
  const fileURL = pathToFileURL(join(root, "README.md"));
  return (await renderer.render(source, { fileURL })).code;
}

// Raw HTML in Markdown runs through a parser that hast-util-raw drives from
// the inside, so a version of one that does not fit the other shows only here.
test("raw HTML around Markdown keeps its text and its order", async () => {
  const html = await md(
    "<blockquote>Earlier text\n\nA **highlighted** line.\n\nConcluding text.</blockquote>\n",
  );
  expect(html.replace(/\s+/g, " ").trim()).toBe(
    "<blockquote>Earlier text <p>A <strong>highlighted</strong> line.</p> <p>Concluding text.</p></blockquote><p></p>",
  );
});

test("raw inline HTML, entities and a table inside details survive", async () => {
  const html = await md(
    "<details><summary>More &amp; less</summary>\n\n| a | b |\n|---|---|\n| 1 | <kbd>x</kbd> |\n\n</details>\n\nText <em>and *both*</em> after.\n",
  );
  const flat = html.replace(/>\s+</g, "><").trim();
  expect(flat).toContain(
    '<summary>More &#x26; less</summary><div class="table-wrap" role="group" tabindex="0" aria-label="Table: a, b"><table>',
  );
  expect(flat).toContain("<td><kbd>x</kbd></td>");
  expect(flat).toContain("</table></div></details>");
  expect(flat).toContain("<p>Text <em>and <em>both</em></em> after.</p>");
});
