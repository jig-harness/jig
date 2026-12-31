// Scope: the dispatcher's client of one Jira Cloud site: the reads and the
// writes that claiming an issue takes. It decides nothing about a claim, sends
// each write once, and never says "no" where it does not know.
import { parseMs } from "../../../../plugin/shared/time.ts";
import { ProgramFailed } from "../host/process.ts";
import {
  type JiraAnswer,
  JiraRefused,
  type JiraRefusal,
  type JiraRequest,
  jiraRest,
  json,
  type Json,
  textOf,
} from "./jira-rest.ts";
import { agentText } from "./jira-agent-text.ts";
import type { JiraSiteSettings } from "./jira-settings.ts";
import { RateLimited, Unanswered } from "./problem.ts";

/** All pages of one list together. */
const PAGED_MS = 60_000;
/** The most that Jira gives at once. */
const PAGE = 100;
const MOST_PAGES = 100;

const ISSUE_FIELDS = "project,summary,status,assignee,labels,updated";

export interface JiraIssue {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly statusId: string;
  readonly statusName: string;
  /** Jira's own: `new`, `indeterminate` (in progress) or `done`. */
  readonly statusCategory: string;
  readonly assigneeId: string | null;
  readonly labels: readonly string[];
  readonly updatedAtMs: number;
}

/** An issue and what people wrote into it, without the formatting. */
export interface JiraText extends JiraIssue {
  readonly description: string;
  readonly comments: readonly {
    readonly id: string;
    readonly author: string;
    readonly text: string;
    readonly createdAtMs: number;
  }[];
}

export interface JiraTransition {
  readonly id: string;
  readonly name: string;
  readonly toStatusId: string;
  readonly toStatusName: string;
  /** As in `JiraIssue`: a target that is `done` closes the issue. */
  readonly toStatusCategory: string;
  readonly fields: readonly {
    readonly fieldId: string;
    readonly name: string;
    readonly required: boolean;
    readonly hasDefault: boolean;
  }[];
}

/** Who did something, as Jira names them; null where it names nobody. */
interface JiraAuthor {
  readonly accountId: string | null;
  readonly accountType: string | null;
}

/** A part that cannot be read is an empty text, or NaN for a time, and never
 * left out: the reader must not take what is left for the whole. */
interface JiraHistoryEntry {
  readonly id: string;
  readonly createdAtMs: number;
  readonly author: JiraAuthor | null;
  readonly items: readonly {
    readonly fieldId: string;
    readonly from: string | null;
    readonly to: string | null;
    /** The name of `from`, where Jira gives one. */
    readonly fromText?: string;
  }[];
}

interface JiraComment {
  readonly id: string;
  readonly author: JiraAuthor | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  /** Without its formatting; null when Jira sent no document. */
  readonly text: string | null;
}

/** What was read of a list. `complete` only when it reached the last page and
 * the list did not move under it. */
export interface JiraList<Entry> {
  readonly entries: readonly Entry[];
  readonly complete: boolean;
}

type JiraWritten =
  | { readonly applied: true }
  | { readonly refused: JiraRefusal };
export type JiraCommentWritten =
  | { readonly commentId: string; readonly createdAtMs: number }
  | { readonly refused: JiraRefusal };

const unreadable = (what: string) =>
  new Unanswered(`What Jira sent about ${what} cannot be read`);

/** Jira finds an issue by its key too, which a move can give to another one. */
const NUMERIC_ID = /^[1-9]\d{0,18}$/;
function numericId(value: string, what: string): string {
  if (!NUMERIC_ID.test(value)) throw new ProgramFailed(`Not a Jira ${what} ID`);
  return value;
}

function authorOf(value: unknown): JiraAuthor | null {
  const { accountId, accountType } = json(value);
  return textOf(accountId) === undefined
    ? null
    : {
        accountId: textOf(accountId) ?? null,
        accountType: textOf(accountType) ?? null,
      };
}

/** Jira writes "none" as null, and its description has it as an empty text. A
 * value that is left out may have been anybody, so like all that cannot be read
 * it becomes an empty text, which is no value here. */
const changedValue = (value: unknown): string | null =>
  value === null || value === "" ? null : (textOf(value) ?? "");

/** Jira's description lets an item leave out the field's ID, as for a link. Its
 * name then stands for it: a field of Jira's own has the same for both. */
const entryOf = (entry: Json): JiraHistoryEntry => ({
  id: textOf(entry.id) ?? "",
  createdAtMs: parseMs(textOf(entry.created) ?? ""),
  author: authorOf(entry.author),
  items: (Array.isArray(entry.items) ? entry.items : [undefined])
    .map(json)
    .map(({ fieldId, field, from, fromString, to }) => {
      const fromText = textOf(fromString);
      return {
        fieldId: textOf(fieldId) ?? textOf(field) ?? "",
        from: changedValue(from),
        to: changedValue(to),
        ...(fromText === undefined ? {} : { fromText }),
      };
    }),
});

const LINES = new Set(["paragraph", "heading", "codeBlock"]);

/** The bare text of a document in Atlassian's format, a line for each paragraph.
 * The proof of a claim and its undo read the marker by it, so what an agent has
 * to see beside the text goes into `agentText` and never in here. */
function plainText(document: unknown): string | null {
  if (json(document).type !== "doc") return null;
  const parts: string[] = [];
  const open: unknown[] = [document];
  while (open.length > 0) {
    const { type, text, content } = json(open.pop());
    if (type === "text") parts.push(textOf(text) ?? "");
    if (type === "hardBreak") parts.push("\n");
    if (LINES.has(String(type))) open.push({ type: "hardBreak" });
    if (Array.isArray(content))
      for (const child of content.toReversed()) open.push(child);
  }
  return parts.join("").trimEnd();
}

const documentOf = (text: string): Json => ({
  type: "doc",
  version: 1,
  content: text.split(/\r?\n/).map((line) => ({
    type: "paragraph",
    ...(line ? { content: [{ type: "text", text: line }] } : {}),
  })),
});

const commentOf = (comment: Json): JiraComment => ({
  id: textOf(comment.id) ?? "",
  author: authorOf(comment.author),
  createdAtMs: parseMs(textOf(comment.created) ?? ""),
  updatedAtMs: parseMs(textOf(comment.updated) ?? ""),
  text: plainText(comment.body),
});

function issueOf(issue: Json, issueId: string, projectId: string): JiraIssue {
  const fields = json(issue.fields);
  const inProject = textOf(json(fields.project).id);
  if (issue.id !== issueId || inProject === undefined)
    throw unreadable(`issue ${issueId}`);
  // It was moved, and its new project may be another Hub's.
  if (inProject !== projectId)
    throw new ProgramFailed(
      `Jira issue ${issueId} does not belong to project ${projectId}`,
    );
  const status = json(fields.status);
  const [key, statusId, statusName, statusCategory] = [
    issue.key,
    status.id,
    status.name,
    json(status.statusCategory).key,
  ].map(textOf);
  const { labels, assignee } = fields;
  const assigneeId = assignee === null ? null : authorOf(assignee)?.accountId;
  const updatedAtMs = parseMs(textOf(fields.updated) ?? "");
  if (
    !key ||
    !statusId ||
    !statusName ||
    !statusCategory ||
    assigneeId === undefined ||
    !Array.isArray(labels) ||
    !labels.every((label) => typeof label === "string") ||
    Number.isNaN(updatedAtMs)
  )
    throw unreadable(`issue ${issueId}`);
  return {
    id: issueId,
    key,
    summary: textOf(fields.summary) ?? "",
    statusId,
    statusName,
    statusCategory,
    assigneeId,
    labels,
    updatedAtMs,
  };
}

function transitionOf(value: unknown): JiraTransition {
  const { id, name, to, fields } = json(value);
  const [given, called, toStatusId, toStatusName, toStatusCategory] = [
    id,
    name,
    json(to).id,
    json(to).name,
    json(json(to).statusCategory).key,
  ].map(textOf);
  if (
    !given ||
    !called ||
    !toStatusId ||
    !toStatusName ||
    !toStatusCategory ||
    typeof fields !== "object" ||
    fields === null
  )
    throw unreadable("the transitions");
  return {
    id: given,
    name: called,
    toStatusId,
    toStatusName,
    toStatusCategory,
    fields: Object.entries(fields).map(([fieldId, meta]) => {
      const field = json(meta);
      return {
        fieldId,
        name: textOf(field.name) ?? fieldId,
        // What Jira does not say counts against the transition.
        required: field.required !== false,
        hasDefault: field.hasDefaultValue === true,
      };
    }),
  };
}

type Ask = (request: JiraRequest) => Promise<JiraAnswer>;

async function read(ask: Ask, request: Omit<JiraRequest, "method" | "done">) {
  const answer = await ask({ ...request, method: "GET", done: 200 });
  if ("refused" in answer) throw new JiraRefused(answer.refused);
  return answer.data;
}

/** What a page adds to the rows already read. Undefined when it does not say
 * which part of the list it is, or begins with another row than the last one
 * read. */
function pageAfter(
  page: Json,
  rows: "values" | "comments",
  at: number,
  last: Json | undefined,
) {
  const { startAt, total, isLast } = page;
  const listed = page[rows];
  if (startAt !== at || !Array.isArray(listed) || !Number.isInteger(total))
    return undefined;
  const held = at + listed.length;
  const found = listed.map(json);
  if (last && found[0]?.id !== last.id) return undefined;
  return {
    rows: last ? found.slice(1) : found,
    total: Number(total),
    isLast: isLast === undefined ? held >= Number(total) : isLast === true,
  };
}

/** Reads a list to its last page. Each later page begins with the last entry
 * read: another one in its place says that the list moved meanwhile, so that
 * one was missed or would come twice. The count alone does not show a deleted
 * comment whose place a new one took. The first page has to be read; when a
 * later one gets no answer, what was read is still worth looking at. */
async function wholeList<Entry>(
  ask: Ask,
  { path, query }: Pick<JiraRequest, "path" | "query">,
  rows: "values" | "comments",
  of: (row: Json) => Entry,
  stop: AbortSignal | undefined,
): Promise<JiraList<Entry>> {
  const late = AbortSignal.timeout(PAGED_MS);
  const signal = stop ? AbortSignal.any([stop, late]) : late;
  const all: Json[] = [];
  let total = 0;
  let reachedEnd = false;
  for (let count = 0; count < MOST_PAGES && !reachedEnd; count += 1) {
    const last = all.at(-1);
    const at = last ? all.length - 1 : 0;
    const answer = await read(ask, {
      path,
      query: { ...query, startAt: String(at), maxResults: String(PAGE) },
      signal,
    }).catch((error: unknown) => {
      const isSilence =
        error instanceof Unanswered && !(error instanceof RateLimited);
      if (last && isSilence) return undefined;
      throw error;
    });
    const page = answer && pageAfter(answer, rows, at, last);
    if (!page && !last) throw unreadable("a list");
    // A list that got shorter has moved an entry past the place read.
    if (!page || page.total < total) break;
    all.push(...page.rows);
    ({ total, isLast: reachedEnd } = page);
    if (page.rows.length === 0) break;
  }
  const ids = new Set(all.map(({ id }) => textOf(id)));
  return {
    entries: all.map(of),
    complete:
      reachedEnd &&
      !ids.has(undefined) &&
      ids.size === all.length &&
      all.length === total,
  };
}

/** One page of the comments, the newest first. For the order see `orderBy` of
 * "Get comments":
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/ */
async function newestPage(
  ask: Ask,
  path: string,
  at: number,
  signal: AbortSignal,
) {
  const query = {
    ...{ orderBy: "-created", startAt: String(at), maxResults: String(PAGE) },
  };
  const answer = await read(ask, { path, query, signal });
  const page = pageAfter(answer, "comments", at, undefined);
  // Without its number nobody could tell whether a comment comes twice.
  const isWhole = page?.rows.every(({ id }) => textOf(id) !== undefined);
  if (!page || !isWhole || (page.rows.length === 0 && !page.isLast))
    throw unreadable("the comments");
  return page;
}

/** The newest comments that `of` gives something for: `most` of them, or all
 * that there are. Any page that does not answer is an error, since the reader
 * could not tell a part from the whole. A list that moves meanwhile is no error.
 * Each later page begins with the last comment read, so that one deleted in
 * between hides none, and what comes twice is taken once. */
async function newestComments<Entry>(
  ask: Ask,
  path: string,
  most: number,
  of: (row: Json) => Entry | undefined,
  stop: AbortSignal | undefined,
): Promise<Entry[]> {
  const late = AbortSignal.timeout(PAGED_MS);
  const signal = stop ? AbortSignal.any([stop, late]) : late;
  const seen = new Map<string, Entry | undefined>();
  const found = () =>
    [...seen.values()].filter((entry) => entry !== undefined).slice(0, most);
  let at = 0;
  let reachedEnd = false;
  for (let count = 0; found().length < most && !reachedEnd; count += 1) {
    if (count === MOST_PAGES) throw unreadable("the comments");
    const { rows, isLast } = await newestPage(ask, path, at, signal);
    for (const row of rows) {
      const id = String(row.id);
      if (!seen.has(id)) seen.set(id, of(row));
    }
    reachedEnd = isLast;
    at += Math.max(1, rows.length - 1);
  }
  return found();
}

/** Reads throw `JiraRefused` for Jira's no. Writes return it, since an error in
 * the hand-over of an effect means that nobody knows. Both throw
 * `JiraRateLimited`, which applied nothing and asks for a wait, and
 * `Unanswered`: a write may then have happened, and only the issue shows it. */
export function jiraClient(
  { base, accountId }: Pick<JiraSiteSettings, "base" | "accountId">,
  token: () => string,
) {
  const ask = jiraRest(base, token);
  const issuePath = (issueId: string, rest = "") =>
    `issue/${numericId(issueId, "issue")}${rest}`;

  /** A stop counts until the write is sent. Then it waits for the answer: a
   * write cut off under way may have happened. */
  async function write(
    request: Omit<JiraRequest, "signal">,
    stop: AbortSignal | undefined,
  ): Promise<JiraAnswer> {
    if (stop?.aborted) throw new ProgramFailed("Stopped before the Jira write");
    return await ask(request);
  }
  async function emptyWrite(
    request: Omit<JiraRequest, "signal" | "done">,
    stop: AbortSignal | undefined,
  ): Promise<JiraWritten> {
    const answer = await write({ ...request, done: 204 }, stop);
    return "refused" in answer ? answer : { applied: true };
  }

  return {
    /** Throws unless the token acts as the configured account: the claim's
     * proof takes that account's changes for the Hub's. */
    async checkAccount(signal?: AbortSignal): Promise<void> {
      const { accountId: actsAs } = await read(ask, { path: "myself", signal });
      if (textOf(actsAs) === undefined) throw unreadable("the token's account");
      if (actsAs !== accountId)
        throw new ProgramFailed(
          "The Jira token belongs to another account than the configured one",
        );
    },

    async readIssue(
      projectId: string,
      issueId: string,
      signal?: AbortSignal,
    ): Promise<JiraIssue> {
      const query = { fields: ISSUE_FIELDS };
      const path = issuePath(issueId);
      return issueOf(
        await read(ask, { path, query, signal }),
        issueId,
        projectId,
      );
    },

    /** The issue with its words, for an agent to read: of the comments that it
     * `wants`, the newest `most`, the oldest of them first. */
    async readText(
      projectId: string,
      issueId: string,
      {
        most,
        wants = () => true,
      }: {
        readonly most: number;
        readonly wants?: (comment: {
          readonly accountId: string | undefined;
          readonly text: string;
        }) => boolean;
      },
      signal?: AbortSignal,
    ): Promise<JiraText> {
      const query = { fields: `${ISSUE_FIELDS},description` };
      const path = issuePath(issueId);
      const answer = await read(ask, { path, query, signal });
      const comments = await newestComments(
        ask,
        issuePath(issueId, "/comment"),
        most,
        (row) => {
          const { id, text, createdAtMs } = commentOf(row);
          const by = json(row.author);
          const accountId = textOf(by.accountId);
          if (text === null || Number.isNaN(createdAtMs)) return undefined;
          const shown = agentText(row.body);
          if (!shown.trim()) return undefined;
          if (!wants({ accountId, text: shown })) return undefined;
          const author = textOf(by.displayName) ?? "unknown";
          return { id, author, text: shown, createdAtMs };
        },
        signal,
      );
      return {
        ...issueOf(answer, issueId, projectId),
        description: agentText(json(answer.fields).description),
        // Jira does not say in which order it gives those of the same moment.
        comments: comments.toSorted(
          (one, other) =>
            one.createdAtMs - other.createdAtMs ||
            Number(one.id) - Number(other.id),
        ),
      };
    },

    /** Those that the workflow offers this account now. */
    async transitions(
      issueId: string,
      signal?: AbortSignal,
    ): Promise<readonly JiraTransition[]> {
      const { transitions } = await read(ask, {
        path: issuePath(issueId, "/transitions"),
        query: { expand: "transitions.fields" },
        signal,
      });
      if (!Array.isArray(transitions)) throw unreadable("the transitions");
      return transitions.map(transitionOf);
    },

    /** Every change of the issue, the oldest first. */
    history: (issueId: string, signal?: AbortSignal) =>
      wholeList(
        ask,
        { path: issuePath(issueId, "/changelog") },
        "values",
        entryOf,
        signal,
      ),

    /** The comments that this account may see, the oldest first. */
    comments: (issueId: string, signal?: AbortSignal) =>
      wholeList(
        ask,
        {
          path: issuePath(issueId, "/comment"),
          query: { orderBy: "created" },
        },
        "comments",
        commentOf,
        signal,
      ),

    /** Null takes the assignee away. */
    async assign(issueId: string, to: string | null, stop?: AbortSignal) {
      // Jira gives `-1` to whomever the project assigns by default.
      if (to === "" || to === "-1")
        throw new ProgramFailed("Not a Jira account ID");
      return await emptyWrite(
        {
          method: "PUT",
          path: issuePath(issueId, "/assignee"),
          body: { accountId: to },
        },
        stop,
      );
    },

    transition: (issueId: string, transitionId: string, stop?: AbortSignal) =>
      emptyWrite(
        {
          method: "POST",
          path: issuePath(issueId, "/transitions"),
          body: { transition: { id: transitionId } },
        },
        stop,
      ),

    /** A plain text, a paragraph for each line. */
    async addComment(
      issueId: string,
      text: string,
      stop?: AbortSignal,
    ): Promise<JiraCommentWritten> {
      const answer = await write(
        {
          method: "POST",
          path: issuePath(issueId, "/comment"),
          body: { body: documentOf(text) },
          done: 201,
        },
        stop,
      );
      if ("refused" in answer) return answer;
      const { id, createdAtMs } = commentOf(answer.data);
      if (!NUMERIC_ID.test(id) || Number.isNaN(createdAtMs))
        throw unreadable("the new comment");
      return { commentId: id, createdAtMs };
    },

    deleteComment: (issueId: string, commentId: string, stop?: AbortSignal) =>
      emptyWrite(
        {
          method: "DELETE",
          path: issuePath(
            issueId,
            `/comment/${numericId(commentId, "comment")}`,
          ),
        },
        stop,
      ),
  };
}
