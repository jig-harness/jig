/**
 * How a merged pull request links each tracker item it names, and so what
 * the follow-up may do with it. Only a closing link moves an item:
 *
 * - **closes**: a closing keyword names it in the description (or, under
 *   `pull_requests.issue_link: refs`, the description's `Refs <KEY>` line;
 *   or a row of a work-batch inventory), in the title where the tracker
 *   reads closing keywords there, or the forge records the pull request as
 *   closing it. The follow-up plans it to the post-merge state.
 * - **contributes**: the description or title names it without a closing
 *   keyword, or only the head branch's name carries its key. The follow-up
 *   leaves it in its state and posts a comment naming the merge.
 * - **ambiguous**: one source closes it while the description only
 *   references it, or the forge's closing links could not be read for an
 *   item no text closes. The follow-up moves nothing and leaves it for a
 *   person: an ambiguous case is never resolved by closing.
 *
 * A branch name is no closing link: a branch is named after the item it was
 * cut for, which may be one the pull request only contributes to. The
 * tracker's own integration may still close that item at the merge, so
 * `referencedItems` reports a contribution found closed by it as ambiguous.
 */

/** Where a pull request names an item. */
export type LinkSource = "description" | "title" | "branch" | "forge";

/** How a pull request links an item: only `closes` moves it. */
export type LinkKind = "closes" | "contributes" | "ambiguous";

/** One item a pull request names, with how it links it. */
export interface ItemLink {
  key: string;
  kind: LinkKind;
  /** The sources that close it. */
  closedBy: LinkSource[];
  /** The sources that name it without closing it. */
  namedBy: LinkSource[];
  /** Why it has its kind, for the report. */
  reason: string;
}

/** What each source says of the items, in canonical keys. */
export interface LinkSignals {
  /** The keys the description closes, in the order written. */
  descriptionCloses: readonly string[];
  /** The keys the description names. */
  descriptionNames: readonly string[];
  /** The keys the title closes, where the tracker reads closing keywords in a title. */
  titleCloses: readonly string[];
  /** The keys the title names. */
  titleNames: readonly string[];
  /** The keys the head branch's name carries. */
  branch: readonly string[];
  /**
   * The keys the forge records the pull request as closing; `null` when
   * the forge was asked and its answer could not be read; `undefined` when
   * the tracker's items are not the forge's own, so it is not asked.
   */
  forgeCloses: readonly string[] | null | undefined;
  /** The epics the description says it is part of: never an item unless closed. */
  epics: readonly string[];
}

function words(sources: readonly LinkSource[]): string {
  const name = (s: LinkSource) =>
    s === "branch"
      ? "the branch name"
      : s === "forge"
        ? "the forge's closing link"
        : `the ${s}`;
  const named = sources.map(name);
  return named.length <= 1
    ? (named[0] ?? "nothing")
    : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;
}

/** `verb` agreeing with how many `sources` there are. */
function verbFor(sources: readonly LinkSource[], verb: string): string {
  return sources.length === 1 ? `${verb}s` : verb;
}

/** An item something closes: delivered, unless the description only references it. */
function closedLink(
  key: string,
  closedBy: LinkSource[],
  namedBy: LinkSource[],
): ItemLink {
  const closers = `${words(closedBy)} ${verbFor(closedBy, "close")} ${key}`;
  const disagrees =
    namedBy.includes("description") && !closedBy.includes("description");
  return disagrees
    ? {
        key,
        kind: "ambiguous",
        closedBy,
        namedBy,
        reason: `${closers}, but the description only references it: a person decides whether the merge delivers it`,
      }
    : { key, kind: "closes", closedBy, namedBy, reason: closers };
}

/** An item nothing closes: referenced, unless the forge's closing links could not be read. */
function openLink(
  key: string,
  namedBy: LinkSource[],
  forgeUnread: boolean,
): ItemLink {
  if (forgeUnread)
    return {
      key,
      kind: "ambiguous",
      closedBy: [],
      namedBy,
      reason: `no text closes ${key} and the forge's closing links could not be read, so whether the merge closes it cannot be told`,
    };
  const onlyBranch = namedBy.length === 1 && namedBy[0] === "branch";
  return {
    key,
    kind: "contributes",
    closedBy: [],
    namedBy,
    reason: onlyBranch
      ? `${key} is named only by the branch name, which is no closing link`
      : `${words(namedBy)} ${verbFor(namedBy, "name")} ${key} without a closing keyword`,
  };
}

/** Every item the pull request names, each once, closing ones first, with how it links each. */
export function classifyLinks(s: LinkSignals): ItemLink[] {
  const order: string[] = [];
  const closedBy = new Map<string, LinkSource[]>();
  const namedBy = new Map<string, LinkSource[]>();
  const add = (
    into: Map<string, LinkSource[]>,
    keys: readonly string[],
    source: LinkSource,
  ) => {
    for (const key of keys) {
      if (!order.includes(key)) order.push(key);
      const list = into.get(key) ?? [];
      if (!list.includes(source)) list.push(source);
      into.set(key, list);
    }
  };
  add(closedBy, s.descriptionCloses, "description");
  add(closedBy, s.titleCloses, "title");
  add(closedBy, s.forgeCloses ?? [], "forge");
  add(namedBy, s.descriptionNames, "description");
  add(namedBy, s.titleNames, "title");
  add(namedBy, s.branch, "branch");
  return order.flatMap((key) => {
    const closing = closedBy.get(key) ?? [];
    // An epic the description is part of is reconciled as an epic, never
    // commented on as an item, unless something closes it.
    if (closing.length === 0 && s.epics.includes(key)) return [];
    const named = namedBy.get(key) ?? [];
    return [
      closing.length > 0
        ? closedLink(key, closing, named)
        : openLink(key, named, s.forgeCloses === null),
    ];
  });
}
