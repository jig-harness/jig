/**
 * What an ADF value from Jira shows (see `adf.ts`): whether it can be
 * rendered at all, and whether the Markdown `adf-markdown.ts` makes of it
 * holds everything the document says.
 *
 * `NODES` models the nodes `adf-markdown.ts` renders and the layout nodes it
 * reads through. A node outside it, an extension for example, still renders
 * its text, but the document does not count as complete, because nothing says
 * what else that node carries.
 */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import type { AdfMark, AdfNode } from "./adf.ts";
import { isMoment } from "./adf-markdown.ts";

/** `unread`: not a renderable document. `partial`: rendered, with a part
 * missing or unknown. */
export type AdfReading = "complete" | "partial" | "unread";

type Attrs = Record<string, unknown>;

interface NodeRule {
  /** The node must have a `content` list, which may be empty. */
  container?: true;
  /** Whether a child of this type is rendered here; absent, any is. */
  child?: (type: string) => boolean;
  /** Whether the attributes the node's meaning depends on are there. */
  attrs?: (a: Attrs) => boolean;
}

const filled = (v: unknown) => typeof v === "string" && v !== "";
const only =
  (...types: string[]) =>
  (type: string) =>
    types.includes(type);

/** A node of blocks: text directly in it has no block to be rendered in. */
const BLOCKS: NodeRule = {
  container: true,
  child: (type) => type !== "text" && type !== "hardBreak",
};
const CARD: NodeRule = { attrs: (a) => filled(a.url) };

const NODES = new Map<string, NodeRule>(
  Object.entries({
    doc: BLOCKS,
    paragraph: {},
    heading: {
      attrs: (a) => [1, 2, 3, 4, 5, 6].some((level) => level === a.level),
    },
    bulletList: { container: true, child: only("listItem") },
    orderedList: { container: true, child: only("listItem") },
    listItem: BLOCKS,
    codeBlock: { child: only("text") },
    blockquote: BLOCKS,
    panel: BLOCKS,
    rule: {},
    table: { container: true, child: only("tableRow") },
    tableRow: { container: true, child: only("tableHeader", "tableCell") },
    tableHeader: BLOCKS,
    tableCell: BLOCKS,
    expand: BLOCKS,
    nestedExpand: BLOCKS,
    layoutSection: { container: true, child: only("layoutColumn") },
    layoutColumn: BLOCKS,
    taskList: { container: true, child: only("taskItem", "taskList") },
    taskItem: { attrs: (a) => a.state === "TODO" || a.state === "DONE" },
    decisionList: { container: true, child: only("decisionItem") },
    decisionItem: {},
    mediaSingle: { container: true, child: only("media", "caption") },
    mediaGroup: { container: true, child: only("media") },
    media: {},
    caption: {},
    text: {},
    hardBreak: {},
    mention: { attrs: (a) => filled(a.text) || filled(a.id) },
    emoji: { attrs: (a) => filled(a.text) || filled(a.shortName) },
    inlineCard: CARD,
    blockCard: CARD,
    embedCard: CARD,
    status: { attrs: (a) => filled(a.text) },
    date: {
      attrs: (a) => filled(a.timestamp) && isMoment(Number(a.timestamp)),
    },
  } satisfies Record<string, NodeRule>),
);

const optional = (v: unknown, valid: (v: unknown) => boolean) =>
  v === undefined || valid(v);

const isMark = (m: unknown): m is AdfMark =>
  isRecord(m) && typeof m.type === "string" && optional(m.attrs, isRecord);

/** Whether each field the renderer reads of a node has its type. */
function isNode(v: unknown): v is AdfNode {
  return (
    isRecord(v) &&
    typeof v.type === "string" &&
    optional(v.text, (t) => typeof t === "string") &&
    optional(v.attrs, isRecord) &&
    optional(v.marks, (m) => Array.isArray(m) && m.every(isMark)) &&
    optional(v.content, Array.isArray)
  );
}

/** Whether a link carries its address. */
const markComplete = (m: AdfMark) => m.type !== "link" || filled(m.attrs?.href);

/** Whether the node itself, its children's own parts aside, is all there. */
function nodeComplete(node: AdfNode): boolean {
  if (node.type === "text")
    return filled(node.text) && (node.marks ?? []).every(markComplete);
  const rule = NODES.get(node.type);
  if (rule === undefined) return false;
  if (rule.container && node.content === undefined) return false;
  if (rule.attrs && !rule.attrs(node.attrs ?? {})) return false;
  const { child } = rule;
  return !child || (node.content ?? []).every((c) => child(c.type));
}

/** What `v`, a rich text field's value, shows as an ADF document. */
export function readAdf(v: unknown): AdfReading {
  if (!isRecord(v) || v.type !== "doc" || !Array.isArray(v.content))
    return "unread";
  const nodes: AdfNode[] = [];
  const pending: unknown[] = [v];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!isNode(node)) return "unread";
    nodes.push(node);
    for (const child of node.content ?? []) pending.push(child);
  }
  return nodes.every(nodeComplete) ? "complete" : "partial";
}
