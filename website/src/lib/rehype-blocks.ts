/**
 * Rehype plugin: the site's form for two kinds of block.
 *
 * - A fenced code block becomes a figure that names its language and carries
 *   a Copy button (scripts/copy.ts copies the code beside it).
 * - A table is wrapped so it scrolls sideways on a narrow screen instead of
 *   widening the page. A command that opens a row is marked, so it may wrap
 *   where an identifier stays in one piece.
 */
interface HNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HNode[];
}

const el = (
  tagName: string,
  properties: Record<string, unknown>,
  children: HNode[],
): HNode => ({ type: "element", tagName, properties, children });

const text = (value: string): HNode => ({ type: "text", value });

/**
 * The language a fenced block names: Shiki records it on the `<pre>`
 * (`data-language`), the plain renderer in the `<code>` class
 * (`language-yaml`). A block with none, or one Shiki calls "plaintext", is
 * "text".
 */
function languageOf(pre: HNode, code: HNode | undefined): string {
  const named = pre.properties?.dataLanguage;
  if (typeof named === "string" && named !== "plaintext") return named;
  const classes = code?.properties?.className;
  const list = Array.isArray(classes) ? classes.map(String) : [];
  const lang = list.find((c) => c.startsWith("language-"));
  return lang ? lang.slice("language-".length) : "text";
}

function codeFigure(pre: HNode): HNode {
  const code = pre.children?.find((c) => c.tagName === "code");
  return el("figure", { className: ["code"] }, [
    el("figcaption", {}, [
      el("span", {}, [text(languageOf(pre, code))]),
      el("button", { type: "button", className: ["copy"], dataCopy: "" }, [
        text("Copy"),
      ]),
    ]),
    pre,
  ]);
}

const textOf = (node: HNode): string =>
  node.value ?? (node.children ?? []).map(textOf).join("");

/** Marks the long commands in the first cell of each row under `node`. */
function markCommands(node: HNode): void {
  for (const child of node.children ?? []) {
    if (child.tagName !== "tr") {
      markCommands(child);
      continue;
    }
    const first = child.children?.find((c) => c.tagName === "td");
    for (const code of first?.children ?? []) {
      const words = textOf(code);
      if (code.tagName === "code" && words.length > 40 && words.includes(" "))
        code.properties = { ...code.properties, className: ["command"] };
    }
  }
}

function transform(node: HNode): void {
  const children = node.children;
  if (!children) return;
  for (const [i, child] of children.entries()) {
    if (child.tagName === "pre") children[i] = codeFigure(child);
    else if (child.tagName === "table") {
      markCommands(child);
      children[i] = el("div", { className: ["table-wrap"] }, [child]);
    } else transform(child);
  }
}

export function rehypeBlocks() {
  return (tree: HNode) => transform(tree);
}
