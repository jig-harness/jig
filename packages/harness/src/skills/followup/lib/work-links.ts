/**
 * Which tracker items each open pull request of a repository works on, and
 * the reverse, for the dashboard's line (`LineLinks`). A pure function of
 * what the tick's query of the repository already read (`forge-batch.ts`):
 * no request of its own.
 *
 * A pull request is linked to an item when
 *
 * - its branch carries the item's key, read under the repository's
 *   branch-name pattern (`keyFromBranch`), as `do-item` names the branches
 *   it opens;
 * - its description closes the item: a `Closes`, `Fixes` or `Resolves`
 *   (any tense, any case) followed by one key or a list of them, outside
 *   code and HTML comments; or
 * - the forge says it closes the item (its closing references), for a
 *   tracker whose items are the forge's own issues.
 *
 * A tracker whose keys are the forge's issue numbers (`#123`) shares them
 * with the pull requests, so an ordinary work link takes a number only from
 * a closing keyword or the forge's closing references, never from a bare
 * mention. A description's `#123` names an issue of the pull request's own
 * repository, so it is read only when the tracker's issues live there.
 * Delegated-merge evidence additionally reads `Refs owner/name#123` when
 * `owner/name` is the configured issue repository.
 */
import {
  assertedText,
  assertedUnquotedText,
  KEY_LIST_SEPARATOR,
} from "../../../../../../plugin/shared/description-text.ts";
import {
  type IssueKeys,
  keyFromBranch,
} from "../../../../../../plugin/shared/tracker/keys.ts";

/** What links one open pull request to the items it works on, as the repository's query read it. */
export interface PrLinkText {
  number: number;
  url: string;
  headRefName: string;
  /** Its description; empty when it has none. */
  body: string;
  /** Whether its head is in another repository (a fork); absent where the read did not say, which no write relies on. */
  crossRepository?: boolean;
  /** The issues the forge says it closes, each with its repository (`owner/name`). */
  /** `null` when the forge could not read the closing-reference connection. */
  closing: ReadonlyArray<{ number: number; repository: string }> | null;
  /** Whether `closing` contains every closing reference. */
  closingComplete?: boolean;
}

/** How a repository's keys are read. */
export interface LinkRules {
  keys: IssueKeys;
  /** `pull_requests.branch_name`, as `keyFromBranch` reads it. */
  branchPattern: string;
  /** The pull requests' own repository (`owner/name`). */
  repository: string;
  /** For a tracker whose keys are the forge's issue numbers, the repository its issues are in; `null` for a tracker with keys of its own. */
  issueRepository: string | null;
}

/** The links of one repository's open pull requests, both ways. */
export interface WorkLinks {
  /** The keys a pull request is linked to, in canonical form; `null` when it is not one the read held, so nothing is known of it. */
  itemsOf(pr: number): string[] | null;
  /** The open pull requests certainly linked to an item, by number; `null` when no certain match exists and a reference listing was incomplete. */
  prsOf(key: string): Array<{ number: number; url: string }> | null;
  /** The open pull requests certainly linked to an item, and whether every possible match was read. */
  prsOfResult?(key: string): {
    prs: Array<{ number: number; url: string }>;
    complete: boolean;
  };
}

/** A word that closes what follows it: `close`, `closes`, `closed`, `fix`, `fixes`, `fixed`, `resolve`, `resolves`, `resolved`. */
const CLOSING = "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)";

function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The keys a description closes, in canonical form, each once, in the order written. */
export function closingKeys(body: string, keys: IssueKeys): string[] {
  return descriptionKeys(body, keys, CLOSING);
}

/** Closing keys restricted to one GitHub issue repository when its number space differs from the PR's. */
export function qualifiedClosingKeys(
  body: string,
  keys: IssueKeys,
  repository: string,
): string[] {
  return descriptionKeys(body, keys, CLOSING, repository);
}

function referenceKeyPattern(
  keys: IssueKeys,
  qualifiedRepository: string | undefined,
  includeBare: boolean,
): string {
  const qualified =
    qualifiedRepository === undefined
      ? undefined
      : `(?<![\\w/.-])${escapeRe(qualifiedRepository)}#[1-9]\\d*(?!\\w)`;
  if (qualified === undefined) return keys.source;
  return includeBare ? `(?:${keys.source}|${qualified})` : qualified;
}

function lineKeys(
  body: string,
  keys: IssueKeys,
  prefix: string,
  qualifiedRepository: string | undefined,
  includeBare: boolean,
): string[] {
  const key = referenceKeyPattern(keys, qualifiedRepository, includeBare);
  const line = new RegExp(
    `${prefix}(?::[ \\t]*|[ \\t]+)(${key}(?:${KEY_LIST_SEPARATOR}${key})*)`,
    "gim",
  );
  const found: string[] = [];
  for (const match of assertedUnquotedText(body).matchAll(line))
    for (const one of (match[1] ?? "").matchAll(new RegExp(key, "gi"))) {
      const text = one[0] ?? "";
      const canonical = keys.normalize(
        text.includes("#") ? text.slice(text.lastIndexOf("#")) : text,
      );
      if (canonical !== null && !found.includes(canonical))
        found.push(canonical);
    }
  return found;
}

/**
 * The keys a description explicitly references as the pull request's work
 * items.  Unlike an incidental reference in prose, an issue-link line starts
 * a line (or a table cell), as the PR-opening and linked-PR readers require.
 * A GitHub tracker in another repository writes qualified references, so
 * accept that form as well as the tracker's ordinary key shape.
 */
export function referencedKeys(
  body: string,
  keys: IssueKeys,
  qualifiedRepository?: string,
  includeBare = false,
): string[] {
  return lineKeys(
    body,
    keys,
    "(?:^|\\|)[ \\t]*refs?",
    qualifiedRepository,
    includeBare,
  );
}

/**
 * The keys a description declares it is part of (`Part of <key>` at the start
 * of a line, outside quotes, code and comments): the epic a step belongs to,
 * not an item it closes.
 */
export function partOfKeys(
  body: string,
  keys: IssueKeys,
  qualifiedRepository?: string,
  includeBare = true,
): string[] {
  return lineKeys(
    body,
    keys,
    "^[ \\t]*part[ \\t]+of",
    qualifiedRepository,
    includeBare,
  );
}

/** A phrase that names an item a pull request contributes to without closing it. */
const REFERENCING =
  "(?:refs?|references?|referencing|related[ \\t]+to|relates[ \\t]+to|contributes[ \\t]+to)";

/**
 * The keys a text names after a referencing phrase (`Refs`, `References`,
 * `Related to`, …), anywhere on a line, or a line-start `Part of`
 * declaration, in canonical form, each once. For a tracker whose keys share
 * the forge's pull-request numbers a bare `#123` may name a pull request, so
 * this is how such a text names an item it does not close;
 * `qualifiedRepository` reads `owner/name#123` references to that issue
 * repository instead.
 */
export function referencingKeys(
  body: string,
  keys: IssueKeys,
  qualifiedRepository?: string,
): string[] {
  return [
    ...new Set([
      ...descriptionKeys(body, keys, REFERENCING, qualifiedRepository),
      ...partOfKeys(
        body,
        keys,
        qualifiedRepository,
        qualifiedRepository === undefined,
      ),
    ]),
  ];
}

/** Keys mentioned as evidence, with no implication that the description closes them. */
export function mentionedKeys(body: string, keys: IssueKeys): string[] {
  const matches = assertedText(body).matchAll(new RegExp(keys.source, "gi"));
  const normalized = [...matches].map((match) => keys.normalize(match[0]));
  return [...new Set(normalized.filter((key): key is string => key !== null))];
}

function descriptionKeys(
  body: string,
  keys: IssueKeys,
  relation: string,
  qualifiedRepository?: string,
): string[] {
  const key =
    qualifiedRepository === undefined
      ? keys.source
      : `(?<![\\w/.-])${escapeRe(qualifiedRepository)}#[1-9]\\d*(?!\\w)`;
  const line = new RegExp(
    `(?<![\\w-])${relation}(?::[ \\t]*|[ \\t]+)(${key}(?:${KEY_LIST_SEPARATOR}${key})*)`,
    "gi",
  );
  const found: string[] = [];
  for (const m of assertedText(body).matchAll(line))
    for (const one of (m[1] ?? "").matchAll(new RegExp(key, "gi"))) {
      const canonical = keys.normalize(
        qualifiedRepository === undefined
          ? one[0]
          : one[0].slice(one[0].lastIndexOf("#")),
      );
      if (canonical !== null && !found.includes(canonical))
        found.push(canonical);
    }
  return found;
}

/** The keys one pull request is certainly linked to, each once: its branch's first, then its description's, then the forge's closing references. */
function itemsOfPr(
  pr: PrLinkText,
  rules: LinkRules,
): { items: string[]; complete: boolean } {
  const { keys } = rules;
  const found: string[] = [];
  const add = (key: string | null) => {
    if (key !== null && !found.includes(key)) found.push(key);
  };
  add(keyFromBranch(pr.headRefName, keys, rules.branchPattern));
  const ownIssues =
    !keys.sharesPullRequestNumbers ||
    (rules.issueRepository !== null &&
      sameRepository(rules.issueRepository, rules.repository));
  if (ownIssues) for (const key of closingKeys(pr.body, keys)) add(key);
  if (keys.sharesPullRequestNumbers && rules.issueRepository !== null) {
    if (pr.closing === null) return { items: found, complete: false };
    for (const ref of pr.closing)
      if (sameRepository(ref.repository, rules.issueRepository))
        add(keys.normalize(String(ref.number)));
    return { items: found, complete: pr.closingComplete !== false };
  }
  return { items: found, complete: true };
}

/** The tracker items whose facets a delegated merge must read, including explicit non-closing references. */
export function mergeItemKeys(
  pr: PrLinkText,
  rules: LinkRules,
): string[] | null {
  const { items, complete } = itemsOfPr(pr, rules);
  if (!complete) return null;
  const { keys, issueRepository, repository } = rules;
  const ownIssues =
    !keys.sharesPullRequestNumbers ||
    (issueRepository !== null && sameRepository(issueRepository, repository));
  const refs = ownIssues ? referencedKeys(pr.body, keys) : [];
  if (keys.sharesPullRequestNumbers && issueRepository !== null)
    refs.push(...referencedKeys(pr.body, keys, issueRepository));
  return [...new Set([...items, ...refs])];
}

/** The links between one repository's open pull requests (`prs`, every one the read held) and its items. */
export function workLinks(
  prs: readonly PrLinkText[],
  rules: LinkRules,
): WorkLinks {
  const items = new Map<number, string[]>();
  const reverse = new Map<string, Array<{ number: number; url: string }>>();
  let incompleteClosingReferences = false;
  for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
    const linkedItems = itemsOfPr(pr, rules);
    if (!linkedItems.complete) incompleteClosingReferences = true;
    else items.set(pr.number, linkedItems.items);
    for (const key of linkedItems.items) {
      const linked = reverse.get(key) ?? [];
      if (!linked.some((l) => l.number === pr.number))
        linked.push({ number: pr.number, url: pr.url });
      reverse.set(key, linked);
    }
  }
  return {
    itemsOf: (pr) => items.get(pr) ?? null,
    prsOfResult: (key) => {
      const linked = reverse.get(rules.keys.normalize(key) ?? key) ?? [];
      return { prs: [...linked], complete: !incompleteClosingReferences };
    },
    prsOf: (key) => {
      const result = reverse.get(rules.keys.normalize(key) ?? key) ?? [];
      return result.length > 0
        ? [...result]
        : incompleteClosingReferences
          ? null
          : [];
    },
  };
}
