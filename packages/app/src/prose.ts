// Scope: Markdown that agents and the Hub write, as a page shows it. The
// parser gives a tree of data, and this file makes its elements, so no text
// reaches the page as HTML. Raw HTML stays the characters it is.
import { autolinksExtension } from "@tanstack/markdown/extensions/autolinks";
import type { BlockNode, InlineNode } from "@tanstack/markdown";
import { parseMarkdown } from "@tanstack/markdown/parser";
import { h } from "./dom.ts";
import { highlighted } from "./highlight.ts";

type Inline = HTMLElement | string;

/** How one kind of text differs from the rest. */
export interface Voice {
  /** Plain words between the marks. */
  readonly words?: (text: string) => Inline[];
  /** Code within a line, whose language no text names. */
  readonly code?: (code: string) => HTMLElement;
  /** False where the text stands in a link of its own. */
  readonly links?: boolean;
}

const MAX_PROSE = 8_192;

/** Preserve line breaks, indentation and whole emoji, whose own parts are such
 * characters, while making hidden characters visible. */
export const revealProse = (text: string) =>
  text.replace(
    /(\p{RGI_Emoji})|[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gv,
    (char, emoji?: string) =>
      emoji || char === "\n" || char === "\t"
        ? char
        : `‹U+${char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}›`,
  );

const clipped = (text: string) =>
  `${revealProse(text.slice(0, MAX_PROSE))}… [Text truncated]`;

const parse = (text: string): BlockNode[] =>
  parseMarkdown(text, {
    extensions: [autolinksExtension()],
    frontmatter: false,
    headingIds: false,
  }).children;

/** Only an HTTP(S) address outside this dashboard. */
function anchor(children: Inline[], href: string, voice: Voice): Inline[] {
  const url = URL.canParse(href) ? new URL(href) : undefined;
  if (
    voice.links === false ||
    !url ||
    !["https:", "http:"].includes(url.protocol) ||
    url.origin === document.location?.origin ||
    url.username ||
    url.password
  )
    return children;
  const link = h("a", "prose-link", ...children);
  if (link.textContent !== url.href) link.append(` (${url.href})`);
  link.href = url.href;
  link.title = url.href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.dataset.focus = `prose ${url.href}`;
  return [link];
}

function mark(node: InlineNode, voice: Voice): Inline[] {
  switch (node.type) {
    case "text": {
      const text = revealProse(node.value);
      return voice.words?.(text) ?? [text];
    }
    case "inlineCode": {
      const code = revealProse(node.value);
      return [voice.code?.(code) ?? h("code", "", code)];
    }
    case "strong":
      return [h("strong", "", ...line(node.children, voice))];
    case "emphasis":
      return [h("em", "", ...line(node.children, voice))];
    case "strike":
      return [h("del", "", ...line(node.children, voice))];
    case "link":
      return anchor(
        line(node.children, { ...voice, links: false }),
        node.href,
        voice,
      );
    // The page loads no picture that its Hub did not ship.
    case "image":
      return anchor(
        [`Image: ${revealProse(node.alt || node.src)}`],
        node.src,
        voice,
      );
    case "break":
      return [h("br")];
    case "footnoteReference":
      return [h("sup", "", `[${node.number}]`)];
    case "inlineHtml":
      return [revealProse(node.value)];
    case "inlineComponent":
      return line(node.children, voice);
  }
}

const line = (nodes: readonly InlineNode[], voice: Voice): Inline[] =>
  nodes.flatMap((node) => mark(node, voice));

type Of<Type extends BlockNode["type"]> = Extract<BlockNode, { type: Type }>;

function list(node: Of<"list">, voice: Voice): HTMLElement {
  const root = h(node.ordered ? "ol" : "ul");
  if (node.start !== undefined && node.start !== 1)
    root.setAttribute("start", String(node.start));
  root.append(
    ...node.items.map(({ checked, children }) => {
      const [first, ...rest] = children;
      const box = checked === undefined ? "" : checked ? "☑ " : "☐ ";
      return h(
        "li",
        box ? "prose-task" : "",
        box,
        // The first words stand beside the mark of their item.
        ...(first?.type === "paragraph"
          ? [...line(first.children, voice), ...blocks(rest, voice)]
          : blocks(children, voice)),
      );
    }),
  );
  return root;
}

function table(node: Of<"table">, voice: Voice): HTMLElement {
  const row = (cells: Of<"table">["header"], tag: "th" | "td") =>
    h(
      "tr",
      "",
      ...cells.map(({ children }) => h(tag, "", ...line(children, voice))),
    );
  return h(
    "div",
    "prose-table",
    h(
      "table",
      "",
      h("thead", "", row(node.header, "th")),
      h("tbody", "", ...node.rows.map((cells) => row(cells, "td"))),
    ),
  );
}

/** Below the headings of the page, which a text cannot outrank. */
const heading = (depth: number) =>
  (["h3", "h4", "h5"] as const)[depth - 1] ?? "h6";

function block(node: BlockNode, voice: Voice): HTMLElement {
  switch (node.type) {
    case "paragraph":
      return h("p", "", ...line(node.children, voice));
    case "heading":
      return h(heading(node.depth), "", ...line(node.children, voice));
    case "code":
      return h(
        "pre",
        "command-text",
        h("code", "", ...highlighted(revealProse(node.value), node.lang)),
      );
    case "list":
      return list(node, voice);
    case "table":
      return table(node, voice);
    case "thematicBreak":
      return h("hr");
    case "html":
      return h("p", "", revealProse(node.value));
    case "footnotes":
      return h(
        "ol",
        "prose-notes",
        ...node.items.map((item) =>
          h("li", "", ...blocks(item.children, voice)),
        ),
      );
    case "blockquote":
      return h("blockquote", "", ...blocks(node.children, voice));
    case "callout":
    case "component":
      return h("div", "", ...blocks(node.children, voice));
  }
}

const blocks = (nodes: readonly BlockNode[], voice: Voice): HTMLElement[] =>
  nodes.map((node) => block(node, voice));

/** The whole text. `className` says what the text is on its page. */
export function prose(
  text: string,
  className = "",
  voice: Voice = {},
): HTMLElement {
  return h(
    "div",
    `prose ${className}`.trimEnd(),
    ...(text.length > MAX_PROSE ? [clipped(text)] : blocks(parse(text), voice)),
  );
}

/** Text that stands within a line or a heading. One that would open a block,
 * a list by its number for one, stays as it is written. */
export function proseLine(text: string, voice: Voice = {}): Inline[] {
  if (text.length > MAX_PROSE) return [clipped(text)];
  const [only, ...more] = parse(text);
  return only?.type === "paragraph" && !more.length
    ? line(only.children, voice)
    : [revealProse(text)];
}
