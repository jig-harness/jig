// Scope: a document of Jira's as an agent reads it, as plain text in which
// nothing is left out without a sign. It fetches nothing. The proof of a claim
// has a reading of its own in `jira.ts`, which must not follow this one.
//
// The kinds of node are those of Atlassian's description and of the schema that
// it links to: https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/
//
// Marks stand in square brackets. What a node holds beside its text (a name, an
// address, its own kind) stays on one line and loses its square brackets, so it
// can look neither like a mark nor like the sign that a text was cut off.
import { isRecord } from "../../../../plugin/shared/guards.ts";
import { isoFromMs } from "../../../../plugin/shared/time.ts";
import { clip } from "../host/issue.ts";

type Json = Readonly<Record<string, unknown>>;
const json = (value: unknown): Json => (isRecord(value) ? value : {});
const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const NAME_LIMIT = 256;
const ADDRESS_LIMIT = 2_048;
const DEEPEST_INDENT = 8;

/** A name on one line; undefined when there is none. The two signs that join
 * letters and emoji stay. */
function nameOf(value: unknown): string | undefined {
  const name = (textOf(value) ?? "")
    .replace(/(?:(?![\u200c\u200d])[\p{Cc}\p{Cf}\s])+/gu, " ")
    .replaceAll("[", "(")
    .replaceAll("]", ")");
  return textOf(clip(name.trim(), NAME_LIMIT, "…"));
}

/** An address, with what no address may hold written as `%5B`. */
function addressOf(value: unknown): string | undefined {
  const address = (textOf(value) ?? "").trim().toWellFormed();
  const plain = address.replace(/[\p{Cc}\p{Cf}\s[\]|]/gu, encodeURIComponent);
  return textOf(clip(plain, ADDRESS_LIMIT, "[address cut off]"));
}

const marked = (kind: string, name?: string) =>
  name === undefined ? `[${kind}]` : `[${kind}: ${name}]`;
const card = ({ url }: Json) =>
  addressOf(url) ?? "[smart link without an address]";

function mention({ text, id }: Json): string {
  const name = nameOf(text)?.replace(/^@+\s*/, "");
  return name && name !== nameOf(id) ? `@${name}` : "[mention without a name]";
}

const date = ({ timestamp }: Json): string =>
  /^-?\d{1,15}$/.test(textOf(timestamp) ?? "")
    ? isoFromMs(Number(timestamp)).replace(/T.*/, "")
    : "[date]";

function media({ alt, url }: Json): string {
  const address = addressOf(url);
  return `${marked("attachment", nameOf(alt))}${address ? ` (${address})` : ""}`;
}

const LEAVES = new Map<unknown, (attrs: Json) => string>([
  ["inlineCard", card],
  ["blockCard", card],
  ["embedCard", card],
  ["mention", mention],
  ["emoji", (of) => nameOf(of.text) ?? nameOf(of.shortName) ?? "[emoji]"],
  ["date", date],
  ["status", (of) => marked("status", nameOf(of.text))],
  ["media", media],
  ["mediaInline", media],
  ["rule", () => "---"],
]);
/** Each ends a line, also an empty one. */
const LINES = new Set("paragraph heading codeBlock hardBreak".split(" "));
const LISTS = new Set(
  "bulletList orderedList taskList decisionList".split(" "),
);
const CELLS = new Set(["tableCell", "tableHeader"]);
/** What follows one of these, or a list, begins on a new line. */
const BLOCKS = new Set(
  "doc blockquote panel layoutSection layoutColumn listItem taskItem blockTaskItem decisionItem table tableRow expand nestedExpand mediaSingle mediaGroup caption blockCard embedCard rule".split(
    " ",
  ),
);

/** What stands before an item of a list; nothing before a list in a list. */
function leadOf(item: Json, list: Json, index: number): string {
  const { state } = json(item.attrs);
  const { order } = json(list.attrs);
  const first = Number.isSafeInteger(order) ? Number(order) : 1;
  if (item.type === "listItem")
    return list.type === "orderedList" ? `${first + index}. ` : "- ";
  if (item.type === "decisionItem")
    return `- ${marked("decision", nameOf(state))} `;
  if (item.type !== "taskItem" && item.type !== "blockTaskItem") return "";
  if (state === "TODO") return "- [ ] ";
  return `- ${state === "DONE" ? "[x]" : marked("task", nameOf(state))} `;
}

/** Whether a space has to keep these words from the ones before them. */
const touches = (before: string, words: string, was: boolean, is: boolean) =>
  (is && /[^\s(]/.test(before)) || (was && /^[^\s.,;:!?)]/u.test(words));

/** Words in a cell of a table, on one line, and with no bar that looks like the
 * end of the cell. A run of blanks is taken whole: a pattern that looks for the
 * line end in it takes ever longer on a long one. */
const inCell = (words: string) =>
  words
    .replace(/[\s\u0085]+/g, (run) =>
      /[\n\v\f\r\u0085\u2028\u2029]/.test(run) ? " / " : run,
    )
    .replace(/https?:\/\/\S+|\|/g, (part) =>
      part === "|" ? "\\|" : part.replaceAll("|", "%7C"),
    );

/** The text so far. Line ends wait for the next words. In a cell of a table
 * they become a slash, so that a row stays on its line. */
function openText() {
  const parts: string[] = [];
  let ends = 0;
  let cells = 0;
  let isCellNew = false;
  let wasApart = false;
  const set = (isNew: boolean, isApart: boolean) => {
    ends = 0;
    isCellNew = isNew;
    wasApart = isApart;
  };
  const breaks = () => {
    if (cells === 0) return "\n".repeat(ends);
    return isCellNew ? "" : " / ";
  };
  const add = (words: string, isApart: boolean) => {
    if (!words) return;
    if (ends > 0) parts.push(breaks());
    else if (touches(parts.at(-1)?.slice(-1) ?? "", words, wasApart, isApart))
      parts.push(" ");
    parts.push(words);
    set(false, isApart);
  };
  return {
    /** Words that stand apart are not joined to those beside them. */
    put: (words: string, isApart = false) =>
      add(cells > 0 ? inCell(words) : words, isApart),
    row: () => add("|", false),
    end(isLine: boolean) {
      ends = isLine ? ends + 1 : Math.max(ends, 1);
    },
    cell(by: 1 | -1) {
      parts.push(by === 1 ? " " : " |");
      cells += by;
      set(by === 1, false);
    },
    whole: () => parts.join("").trimEnd(),
  };
}
type Text = ReturnType<typeof openText>;

/** The address behind a node as Jira sent it, or an empty text for a link
 * without one. */
function linkOf({ marks }: Json): string | undefined {
  const link = (Array.isArray(marks) ? marks.map(json) : []).find(
    ({ type }) => type === "link",
  );
  return link && (textOf(json(link.attrs).href) ?? "");
}

/** A node whose content is over, with the address that is still to be shown. */
interface End {
  readonly ends: string;
  readonly link: string | undefined;
}

interface Part {
  readonly node: Json;
  readonly lead: string;
  readonly depth: number;
}

function childrenOf({ node, depth }: Part): Part[] {
  const isList = LISTS.has(String(node.type));
  const indent = "  ".repeat(Math.min(depth, DEEPEST_INDENT));
  const content = Array.isArray(node.content) ? node.content.map(json) : [];
  return content.map((child, index) => {
    const lead = isList ? leadOf(child, node, index) : "";
    return {
      ...{ node: child, lead: lead && indent + lead },
      depth: isList ? depth + 1 : depth,
    };
  });
}

/** The address behind a node that holds others, unless one of these has it. */
function linkAround(node: Json): string | undefined {
  const link = linkOf(node);
  const content = Array.isArray(node.content) ? node.content.map(json) : [];
  return content.some((child) => linkOf(child) === link) ? undefined : link;
}

const shownLink = (link: string) =>
  `(${addressOf(link) ?? "link without an address"})`;

/** Writes nodes that hold no others, with the address behind each. Words that
 * follow each other with one address have it once, after the last. */
function leavesOf(text: Text) {
  let linked = "";
  return (node: Json, words: string, next?: Part | End) => {
    text.put(words, node.type !== "text");
    const link = linkOf(node);
    if (link === undefined) return;
    linked += words;
    if (
      next &&
      "node" in next &&
      isLeaf(next.node) &&
      linkOf(next.node) === link
    )
      return;
    if (linked !== link) text.put(` ${shownLink(link)}`);
    linked = "";
  };
}

/** Writes what stands before the content of a node. */
function begin(text: Text, type: string, attrs: Json) {
  if (CELLS.has(type)) text.cell(1);
  else if (type === "tableRow") text.row();
  else if (type === "expand" || type === "nestedExpand") {
    text.put(marked("section", nameOf(attrs.title)));
    text.end(false);
  } else if (![LINES, LISTS, BLOCKS].some((known) => known.has(type)))
    text.put(marked("unknown part", nameOf(type)), true);
}

/** Writes what stands after it. */
function finish(text: Text, { ends: type, link }: End) {
  if (link !== undefined) text.put(shownLink(link), true);
  if (CELLS.has(type)) text.cell(-1);
  else if (LINES.has(type)) text.end(true);
  else if (LISTS.has(type) || BLOCKS.has(type)) text.end(false);
}

const isLeaf = ({ type }: Json) => type === "text" || LEAVES.has(type);

/** The words of a node that holds no others. */
const wordsOf = (type: string, { text, attrs }: Json): string | undefined =>
  type === "text" ? (textOf(text) ?? "") : LEAVES.get(type)?.(json(attrs));

/** Without recursion: a document can be nested deeper than a stack is. */
function documentText(document: Json): string {
  const text = openText();
  const leaf = leavesOf(text);
  const open: (Part | End)[] = [{ node: document, lead: "", depth: 0 }];
  for (let part = open.pop(); part !== undefined; part = open.pop()) {
    if ("ends" in part) {
      finish(text, part);
      continue;
    }
    const { node, lead } = part;
    const type = textOf(node.type) ?? "";
    const words = wordsOf(type, node);
    text.put(lead);
    if (words === undefined) begin(text, type, json(node.attrs));
    else leaf(node, words, open.at(-1));
    open.push({
      ends: type,
      link: words === undefined ? linkAround(node) : undefined,
    });
    for (const child of childrenOf(part).toReversed()) open.push(child);
  }
  return text.whole();
}

/** The words of an issue's description or of a comment. Nothing for an issue
 * without a description. */
export function agentText(document: unknown): string {
  if (document === undefined || document === null || document === "") return "";
  return json(document).type === "doc"
    ? documentText(json(document))
    : "[This text could not be read]";
}
