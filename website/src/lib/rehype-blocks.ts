/**
 * Rehype plugin: the site's form for two kinds of block.
 *
 * - A fenced code block becomes a figure that names its language and carries
 *   a Copy button (scripts/copy.ts copies the code beside it).
 * - A table is wrapped so it scrolls sideways on a narrow screen instead of
 *   widening the page. The wrapper takes the keyboard's focus, so its arrow
 *   keys scroll it, and is named after the table's columns. A command that opens a row is marked, so it may wrap
 *   where an identifier stays in one piece.
 * - A table of three or more columns is marked `rows`, and each cell carries
 *   its column's heading, so a phone shows each row as a block of its own
 *   (styles/global.css). The roles keep it a table for a screen reader there.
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

/** Every element under `node` with this name. */
const all = (node: HNode, tagName: string): HNode[] =>
  (node.children ?? []).flatMap((child) =>
    child.tagName === tagName ? [child] : all(child, tagName),
  );

const ROLES: Readonly<Record<string, string>> = {
  thead: "rowgroup",
  tbody: "rowgroup",
  tr: "row",
  th: "columnheader",
  td: "cell",
};

/** Prepares a table to be read row by row; false for one of two columns. */
function markRows(table: HNode): boolean {
  const heads = all(table, "th").map((th) => textOf(th).trim());
  if (heads.length < 3) return false;
  for (const [tagName, role] of Object.entries(ROLES))
    for (const part of all(table, tagName))
      part.properties = { ...part.properties, role };
  for (const row of all(table, "tr"))
    for (const [i, cell] of all(row, "td").entries())
      cell.properties = { ...cell.properties, dataLabel: heads[i] ?? "" };
  table.properties = { ...table.properties, role: "table" };
  return true;
}

/** The scrolling box around a table, which a keyboard can reach by the columns' names. */
const wrapped = (table: HNode): HNode =>
  el(
    "div",
    {
      className: markRows(table) ? ["table-wrap", "rows"] : ["table-wrap"],
      role: "group",
      tabIndex: 0,
      ariaLabel: `Table: ${all(table, "th")
        .map((th) => textOf(th).trim())
        .filter(Boolean)
        .join(", ")}`,
    },
    [table],
  );

function transform(node: HNode): void {
  const children = node.children;
  if (!children) return;
  for (const [i, child] of children.entries()) {
    if (child.tagName === "pre") children[i] = codeFigure(child);
    else if (child.tagName === "table") {
      markCommands(child);
      children[i] = wrapped(child);
    } else transform(child);
  }
}

export function rehypeBlocks() {
  return (tree: HNode) => transform(tree);
}
