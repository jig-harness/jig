import { expect, test } from "bun:test";
import { join } from "node:path";
import { markdownOptions } from "./markdown-options.ts";

const repoRoot = join(import.meta.dir, "../../..");

async function render(source: string): Promise<string> {
  const options = markdownOptions({ root: repoRoot });
  const processor = await options.processor.createRenderer(options);
  return (await processor.render(source)).code;
}

test("a fenced block is highlighted with palette variables and labelled with its language", async () => {
  const html = await render("```typescript\nconst a = 1;\n```\n");
  expect(html).toContain("<figcaption><span>typescript</span>");
  expect(html).toContain("color:var(--astro-code-token-keyword)");
  expect(html).not.toMatch(/color:#[0-9a-f]{3,8}/i);
});

test("a fenced block without a language is labelled text", async () => {
  const html = await render("```\nplain words\n```\n");
  expect(html).toContain("<figcaption><span>text</span>");
});

test("every palette variable a diff block uses is defined in the stylesheet", async () => {
  const css = await Bun.file(
    join(import.meta.dir, "../styles/global.css"),
  ).text();
  const defined = new Set(css.match(/--astro-code-[a-z-]+(?=\s*:)/g));
  const html = await render("```diff\n- removed\n+ added\n! changed\n```\n");
  const used = new Set(html.match(/--astro-code-[a-z-]+/g));
  expect(used.has("--astro-code-token-inserted")).toBe(true);
  expect([...used].filter((name) => !defined.has(name))).toEqual([]);
});

test("a command that opens a table row may wrap, an identifier may not", async () => {
  const long = 'bun "tools/run.ts" -- check --all --json <file>';
  const html = await render(
    `| Script | What it does |\n| --- | --- |\n| \`${long}\` | Checks |\n| \`pull_requests.base_rules\` | Names \`${long}\` |\n`,
  );
  expect(html.match(/<code class="command">/g)).toHaveLength(1);
  expect(html).toContain("<code>pull_requests.base_rules</code>");
});

test("a table of three columns names each cell's column, a narrower one does not", async () => {
  const html = await render(
    "| Key | Run by | Meaning |\n| --- | --- | --- |\n| a | b | c |\n\n| Key | Meaning |\n| --- | --- |\n| d | e |\n",
  );
  expect(html).toMatch(
    /<div class="table-wrap rows" role="group" tabindex="0" aria-label="Table: Key, Run by, Meaning">\s*<table role="table">/,
  );
  expect(html).toContain('<td role="cell" data-label="Run by">b</td>');
  expect(html).toMatch(
    /<div class="table-wrap" role="group" tabindex="0" aria-label="Table: Key, Meaning">\s*<table>/,
  );
  expect(html).toContain("<td>e</td>");
});
