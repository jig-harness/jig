// Scope: the lines of the Inbox that name work without an item of its own, each
// with its way to Work.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h, link } from "./dom.ts";
import { relayHref } from "./routes.ts";
import type { UnaskedWork } from "./unasked-work.ts";

/** One sentence for one piece of work, or one for several and their list. */
function namedLine(
  rows: readonly ViewerRowUpdate[],
  one: (name: string) => string,
  several: (count: number) => string,
): HTMLElement[] {
  const [first, ...more] = rows;
  if (!first) return [];
  const open = ({ workId }: ViewerRowUpdate, words: string) => {
    const node = link(words, relayHref("work", workId));
    node.dataset.focus = `unasked ${workId}`;
    return node;
  };
  const nameOf = ({ title, workId }: ViewerRowUpdate) => title ?? workId;
  if (!more.length)
    return [
      h(
        "p",
        "inbox-unasked",
        `${one(`“${nameOf(first)}”`)} `,
        open(first, "Open it in Work"),
      ),
    ];
  return [
    h(
      "div",
      "inbox-unasked",
      h("p", "", several(rows.length)),
      h("ul", "", ...rows.map((row) => h("li", "", open(row, nameOf(row))))),
    ),
  ];
}

export const decisionsLine = ({ decisions }: UnaskedWork): HTMLElement[] =>
  namedLine(
    decisions,
    (name) => `${name} waits for a person, and Jig sends no question for it.`,
    (count) =>
      `${count} items in Work wait for a person, and Jig sends no question for them.`,
  );

export const behindBaseLine = ({ behindBase }: UnaskedWork): HTMLElement[] =>
  namedLine(
    behindBase,
    (name) =>
      `${name} also waits for a check that is red on the base branch. There is nothing to press for it.`,
    (count) =>
      `${count} more pull requests wait for a check that is red on the base branch. There is nothing to press for them.`,
  );
