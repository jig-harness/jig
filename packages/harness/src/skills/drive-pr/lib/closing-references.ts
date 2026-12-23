/**
 * GitHub closes every issue named after a closing keyword anywhere in a pull
 * request's description, including a passing mention in prose
 * (`then closes #123`). The forge records those links as the pull request's
 * `closingIssuesReferences`, so this module reads that connection and compares
 * it with the issues the pull request actually delivers: the issue its branch
 * or a top-level closing trailer names, and the rows of a work-batch
 * inventory. Any other issue is reported, and the description is rewritten so
 * the extra issue is referenced rather than named after a closing keyword.
 *
 * The forge, not a pattern over the description, decides what the merge would
 * close. A pattern is used only to locate the wording to rewrite once an extra
 * issue is known.
 */
import { issueOfBranch } from "@jig/protocol/attempt-branch";
import { readConfig } from "../../../../../../plugin/shared/consumer.ts";
import { KEY_LIST_SEPARATOR } from "../../../../../../plugin/shared/description-text.ts";
import { ghCall } from "../../../../../../plugin/shared/drive/proc.ts";
import { parsePrPolicy } from "../../../../../../plugin/shared/drive/pr-policy.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { markdownVisibleTextLines } from "../../../../../../plugin/shared/markdown-text.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { trackerConfigFrom } from "../../../../../../plugin/shared/tracker/config.ts";
import {
  type IssueKeys,
  issueKeysOf,
  keyFromBranch,
} from "../../../../../../plugin/shared/tracker/keys.ts";
import { topLevelParagraphs } from "./markdown-paragraphs.ts";

/** One issue a pull request's merge would close. */
export interface ClosingRef {
  /** `owner/name`, lower case. */
  readonly repository: string;
  readonly number: number;
}

/** An extra issue, with how a person reads it. */
export interface ExtraClosingRef extends ClosingRef {
  readonly label: string;
}

/** What the check needs of the pull request as the forge shows it. */
export interface PullClosingState {
  readonly id: string;
  readonly body: string;
  readonly updatedAt: string;
  readonly headRefName: string;
  readonly repository: string;
  readonly closing: readonly ClosingRef[];
}

/** The repository's rules for reading its own items. */
export interface ClosingRules {
  /** The pull request's repository, lower case. */
  readonly repository: string;
  /** Where the tracker's GitHub issues live, lower case. */
  readonly issueRepository: string;
  readonly keys: IssueKeys;
  readonly branchPattern: string;
}

/** The outcome of checking one pull request. */
export interface ClosingCheck {
  readonly extras: readonly ExtraClosingRef[];
  /** Whether the description was rewritten to stop closing an extra issue. */
  readonly rewritten: boolean;
}

export type ClosingFailure =
  | "forge-unreadable"
  | "rules-unreadable"
  | "closing-references-incomplete"
  | "description-unrewritable"
  | "description-moved"
  | "body-write-failed";

const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const TRAILER_KEYWORD = "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)";
const BATCH_HEADER =
  /^\s*\|\s*issue\s*\|\s*commits\s*\|\s*what changed\s*\|\s*$/i;
const BATCH_SEPARATOR = /^\s*\|[\s:|-]+\|\s*$/;

const lowerRepo = (repository: string): string => repository.toLowerCase();

/** The repository's rules from the configuration, or why they cannot be read. */
function closingRulesFor(
  repository: string,
): Outcome<ClosingRules, "rules-unreadable"> {
  try {
    const values = readConfig();
    const tracker = trackerConfigFrom(values);
    const keys = issueKeysOf(tracker);
    if (keys === null) {
      return failed(
        "rules-unreadable",
        "the tracker's key shape cannot be told from the configuration",
      );
    }
    const branchPattern = parsePrPolicy(values).branchName;
    const issueRepository =
      tracker.adapter === "github" && tracker.github.repository !== null
        ? lowerRepo(tracker.github.repository)
        : lowerRepo(repository);
    return ok({
      repository: lowerRepo(repository),
      issueRepository,
      keys,
      branchPattern,
    });
  } catch (error) {
    return failed(
      "rules-unreadable",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
}

function keyPattern(keys: IssueKeys): string {
  return keys.source;
}

function allKeysIn(text: string, keys: IssueKeys): string[] {
  const pattern = new RegExp(keyPattern(keys), "gi");
  const found: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const key = keys.normalize(match[0]);
    if (key !== null && !found.includes(key)) found.push(key);
  }
  return found;
}

/** The keys a description's own closing trailers name, outside code and prose lists. */
function trailerKeys(body: string, keys: IssueKeys): string[] {
  const key = keyPattern(keys);
  const trailer = new RegExp(
    `^[ \\t]*${TRAILER_KEYWORD}(?::[ \\t]*|[ \\t]+)(${key}(?:${KEY_LIST_SEPARATOR}${key})*)[ \\t\\r]*$`,
    "i",
  );
  const found: string[] = [];
  for (const paragraph of topLevelParagraphs(body)) {
    for (const line of paragraph.split(/\r?\n/)) {
      const match = trailer.exec(line);
      if (match === null) continue;
      for (const keyText of (match[1] ?? "").matchAll(new RegExp(key, "gi"))) {
        const canonical = keys.normalize(keyText[0]);
        if (canonical !== null && !found.includes(canonical))
          found.push(canonical);
      }
    }
  }
  return found;
}

/** The keys a work-batch inventory table's Issue cells name. */
function batchKeys(body: string, keys: IssueKeys): string[] {
  const lines = markdownVisibleTextLines(body);
  const cells: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!BATCH_HEADER.test(lines[i] ?? "")) continue;
    if (!BATCH_SEPARATOR.test(lines[i + 1] ?? "")) continue;
    for (let j = i + 2; j < lines.length; j++) {
      const line = lines[j] ?? "";
      if (!/^\s*\|/.test(line)) break;
      const cell = /^\s*\|\s*([^|]*)\|/.exec(line)?.[1];
      if (cell !== undefined) cells.push(cell);
    }
  }
  return cells.flatMap((cell) => allKeysIn(cell, keys));
}

/** The issue a branch names, under the configured pattern or the Hub's attempt branch. */
function branchKey(
  headRefName: string,
  keys: IssueKeys,
  branchPattern: string,
): string | null {
  const patterned = keyFromBranch(headRefName, keys, branchPattern);
  if (patterned !== null) return patterned;
  if (!keys.sharesPullRequestNumbers) return null;
  const attempt = issueOfBranch(headRefName);
  return attempt === undefined ? null : keys.normalize(attempt);
}

/** The issue references the pull request delivers: its own item and a batch's items. */
function ownClosingReferences(
  state: Pick<PullClosingState, "body" | "headRefName" | "repository">,
  rules: ClosingRules,
): ClosingRef[] {
  const own: ClosingRef[] = [];
  const add = (repository: string, number: number): void => {
    if (
      !own.some(
        (ref) =>
          ref.repository === lowerRepo(repository) && ref.number === number,
      )
    )
      own.push({ repository: lowerRepo(repository), number });
  };
  const addKey = (key: string): void => {
    if (!rules.keys.sharesPullRequestNumbers) return;
    const number = Number(key.replace(/^#/, ""));
    if (Number.isSafeInteger(number) && number > 0)
      add(rules.issueRepository, number);
  };
  const fromBranch = branchKey(
    state.headRefName,
    rules.keys,
    rules.branchPattern,
  );
  if (fromBranch !== null) addKey(fromBranch);
  for (const key of [
    ...trailerKeys(state.body, rules.keys),
    ...batchKeys(state.body, rules.keys),
  ])
    addKey(key);
  return own;
}

/** The forge's closing references that are not items this pull request delivers. */
export function extraClosingReferences(
  state: Pick<
    PullClosingState,
    "body" | "headRefName" | "repository" | "closing"
  >,
  rules: ClosingRules,
): ExtraClosingRef[] {
  const own = ownClosingReferences(state, rules);
  const seen = new Set<string>();
  const extras: ExtraClosingRef[] = [];
  for (const ref of state.closing) {
    const repository = lowerRepo(ref.repository);
    const key = `${repository}#${ref.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (
      own.some(
        (item) => item.repository === repository && item.number === ref.number,
      )
    )
      continue;
    extras.push({
      repository,
      number: ref.number,
      label:
        repository === rules.repository
          ? `#${ref.number}`
          : `${ref.repository}#${ref.number}`,
    });
  }
  return extras;
}

const TARGET =
  "(?:https?:\\/\\/[^\\s/]+\\/[\\w.-]+\\/[\\w.-]+\\/issues\\/[1-9]\\d*|(?:[\\w.-]+\\/[\\w.-]+)?#[1-9]\\d*)";
const TARGET_RE = new RegExp(TARGET, "gi");
const CLOSING_PHRASE = new RegExp(
  `(?<![\\w-])(close[sd]?|fix(?:e[sd])?|resolve[sd]?)([ \\t]*:[ \\t]*|[ \\t]+)(${TARGET}(?:${KEY_LIST_SEPARATOR}${TARGET})*)`,
  "gi",
);

function targetRef(raw: string, pullRepository: string): ClosingRef | null {
  const url =
    /^https?:\/\/[^/]+\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)\/?$/i.exec(raw);
  if (url !== null)
    return {
      repository: lowerRepo(url[1] ?? ""),
      number: Number(url[2]),
    };
  const hash = raw.lastIndexOf("#");
  if (hash === -1) return null;
  const place = raw.slice(0, hash);
  const number = Number(raw.slice(hash + 1));
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return {
    repository: place === "" ? lowerRepo(pullRepository) : lowerRepo(place),
    number,
  };
}

function referenceWord(keyword: string): string {
  const lower = keyword.toLowerCase();
  const base = lower.endsWith("d")
    ? "referenced"
    : lower.endsWith("s")
      ? "references"
      : "reference";
  return /^[A-Z]/.test(keyword)
    ? `${base.slice(0, 1).toUpperCase()}${base.slice(1)}`
    : base;
}

function sameRef(a: ClosingRef, b: ClosingRef): boolean {
  return a.repository === b.repository && a.number === b.number;
}

/**
 * Rewrite closing keywords naming `extras` so GitHub no longer closes them.
 * A keyword whose list also names an item the pull request delivers keeps that
 * item closed; the extra items in the same list move to referencing wording.
 */
export function rewriteExtraClosingKeywords(
  body: string,
  extras: readonly ClosingRef[],
  pullRepository: string,
): string {
  const isExtra = (raw: string): boolean => {
    const ref = targetRef(raw, pullRepository);
    return ref !== null && extras.some((extra) => sameRef(extra, ref));
  };
  let result = body;
  for (const match of [...body.matchAll(CLOSING_PHRASE)].reverse()) {
    const keyword = match[1] ?? "";
    const separator = match[2] ?? "";
    const list = match[3] ?? "";
    const tokens = [...list.matchAll(TARGET_RE)].map((token) => ({
      raw: token[0],
      extra: isExtra(token[0]),
    }));
    if (!tokens.some((token) => token.extra)) continue;
    const own = tokens.filter((token) => !token.extra).map((t) => t.raw);
    const extra = tokens.filter((token) => token.extra).map((t) => t.raw);
    let replacement: string;
    if (own.length === 0) {
      replacement = `${referenceWord(keyword)}${separator}${extra.join(", ")}`;
    } else if (extra.length === 0) {
      replacement = match[0];
    } else {
      replacement = `${keyword}${separator}${own.join(", ")}, references ${extra.join(", ")}`;
    }
    const start = match.index ?? 0;
    result =
      result.slice(0, start) +
      replacement +
      result.slice(start + match[0].length);
  }
  return result;
}

/** The issue references named after closing keywords in `body`. */
export function closingReferencesInText(
  body: string,
  pullRepository: string,
): ClosingRef[] {
  const found: ClosingRef[] = [];
  for (const match of body.matchAll(CLOSING_PHRASE)) {
    const list = match[3] ?? "";
    for (const token of list.matchAll(TARGET_RE)) {
      const ref = targetRef(token[0], pullRepository);
      if (ref !== null && !found.some((item) => sameRef(item, ref)))
        found.push(ref);
    }
  }
  return found;
}

async function repositorySlug(): Promise<Outcome<string, "forge-unreadable">> {
  const r = await ghCall([
    "repo",
    "view",
    "--json",
    "nameWithOwner",
    "--jq",
    ".nameWithOwner",
  ]);
  if (r.code !== 0)
    return failed(
      "forge-unreadable",
      `gh repo view failed (exit ${r.code})${r.stderr.trim() === "" ? "" : `: ${r.stderr.trim().split("\n").at(-1)}`}`,
    );
  const slug = r.stdout.trim();
  if (!REPOSITORY.test(slug))
    return failed(
      "forge-unreadable",
      "gh repo view returned no repository name",
    );
  return ok(slug);
}

const CLOSING_QUERY = `query DriveClosingReferences($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      id
      body
      updatedAt
      headRefName
      closingIssuesReferences(first: 100) {
        pageInfo { hasNextPage }
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

const UPDATE_MUTATION = `mutation DriveUpdatePullRequestBody($id: ID!, $body: String!) {
  updatePullRequest(input: { pullRequestId: $id, body: $body }) {
    pullRequest { id body }
  }
}`;

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1) ?? "";
}

/** Read the pull request's description, branch, id and forge closing references. */
async function readPullClosingState(
  pr: string,
  knownRepository?: string,
): Promise<
  Outcome<
    PullClosingState,
    "forge-unreadable" | "closing-references-incomplete"
  >
> {
  const slug =
    knownRepository === undefined
      ? await repositorySlug()
      : ok(knownRepository);
  if (!slug.ok) return failed("forge-unreadable", slug.failure.reason);
  const [owner, name] = slug.value.split("/");
  if (owner === undefined || name === undefined)
    return failed("forge-unreadable", `'${slug.value}' is not owner/name`);
  const r = await ghCall([
    "api",
    "graphql",
    "-f",
    `query=${CLOSING_QUERY}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `number=${pr}`,
  ]);
  if (r.code !== 0)
    return failed(
      "forge-unreadable",
      `the forge read failed (exit ${r.code})${r.stderr.trim() === "" ? "" : `: ${lastLine(r.stderr)}`}`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return failed("forge-unreadable", "the forge returned no JSON");
  }
  if (!isRecord(parsed) || parsed.errors !== undefined)
    return failed(
      "forge-unreadable",
      "the forge refused the closing-references query",
    );
  const repository = isRecord(parsed.data) ? parsed.data.repository : undefined;
  if (!isRecord(repository))
    return failed("forge-unreadable", "the forge returned no repository");
  const pull = repository.pullRequest;
  if (
    !isRecord(pull) ||
    typeof pull.id !== "string" ||
    typeof pull.body !== "string" ||
    typeof pull.updatedAt !== "string" ||
    typeof pull.headRefName !== "string"
  )
    return failed(
      "forge-unreadable",
      "the forge returned no pull request description",
    );
  const links = pull.closingIssuesReferences;
  if (
    !isRecord(links) ||
    !Array.isArray(links.nodes) ||
    !isRecord(links.pageInfo)
  )
    return failed(
      "forge-unreadable",
      "the forge returned no closing references",
    );
  if (links.pageInfo.hasNextPage !== false)
    return failed(
      "closing-references-incomplete",
      "the forge has more closing references than one page; refusing to judge a partial list",
    );
  const closing: ClosingRef[] = [];
  for (const node of links.nodes) {
    const number = isRecord(node) ? node.number : undefined;
    const ownerRepo =
      isRecord(node) && isRecord(node.repository)
        ? node.repository.nameWithOwner
        : undefined;
    if (
      typeof number !== "number" ||
      !Number.isSafeInteger(number) ||
      typeof ownerRepo !== "string"
    )
      return failed(
        "forge-unreadable",
        "a closing reference could not be read",
      );
    closing.push({ repository: lowerRepo(ownerRepo), number });
  }
  const nameWithOwner =
    typeof repository.nameWithOwner === "string"
      ? repository.nameWithOwner
      : slug.value;
  return ok({
    id: pull.id,
    body: pull.body,
    updatedAt: pull.updatedAt,
    headRefName: pull.headRefName,
    repository: nameWithOwner,
    closing,
  });
}

/** The `gh` arguments that replace a pull request's description; the variables match the mutation's. */
export function pullBodyWriteArgs(id: string, body: string): string[] {
  const query = `query=${UPDATE_MUTATION}`;
  return [
    "api",
    "graphql",
    "-f",
    query,
    "-f",
    `id=${id}`,
    "-f",
    `body=${body}`,
  ];
}

/** Replace the pull request's description, confirming the answer carries the new body. */
async function writePullBody(
  id: string,
  body: string,
): Promise<Outcome<void, "body-write-failed">> {
  const r = await ghCall(pullBodyWriteArgs(id, body));
  if (r.code !== 0)
    return failed(
      "body-write-failed",
      `the description write failed (exit ${r.code})${r.stderr.trim() === "" ? "" : `: ${lastLine(r.stderr)}`}`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return failed(
      "body-write-failed",
      "the description write returned no JSON",
    );
  }
  if (!isRecord(parsed) || parsed.errors !== undefined)
    return failed(
      "body-write-failed",
      "the forge refused the description update",
    );
  const data = isRecord(parsed.data)
    ? parsed.data.updatePullRequest
    : undefined;
  const pull = isRecord(data) ? data.pullRequest : undefined;
  if (!isRecord(pull) || pull.body !== body)
    return failed(
      "body-write-failed",
      "the forge did not confirm the rewritten description",
    );
  return ok(undefined);
}

function closingRefList(extras: readonly ExtraClosingRef[]): string {
  return extras.map((extra) => extra.label).join(", ");
}

/**
 * Compare the forge's closing references with the pull request's own items and
 * rewrite its description when extra issues are named after closing keywords.
 */
export async function enforcePullClosingReferences(
  pr: string,
): Promise<Outcome<ClosingCheck, ClosingFailure>> {
  const first = await readPullClosingState(pr);
  if (!first.ok)
    return failed(
      first.failure.code === "closing-references-incomplete"
        ? "closing-references-incomplete"
        : "forge-unreadable",
      first.failure.reason,
    );
  const rules = closingRulesFor(first.value.repository);
  if (!rules.ok) return failed("rules-unreadable", rules.failure.reason);
  const extras = extraClosingReferences(first.value, rules.value);
  if (extras.length === 0) return ok({ extras: [], rewritten: false });
  const named = closingReferencesInText(
    first.value.body,
    first.value.repository,
  );
  const unnamed = extras.filter(
    (extra) => !named.some((ref) => sameRef(ref, extra)),
  );
  if (unnamed.length > 0)
    return failed(
      "description-unrewritable",
      `PR #${pr}'s merge would close ${closingRefList(extras)}; ${closingRefList(unnamed)} ${unnamed.length === 1 ? "is" : "are"} not named after a closing keyword in its description (a commit, the title or a manual link closes ${unnamed.length === 1 ? "it" : "them"}), so rewriting the description cannot stop that; unlink ${unnamed.length === 1 ? "it" : "them"} by hand before marking it Ready`,
    );
  const rewritten = rewriteExtraClosingKeywords(
    first.value.body,
    extras,
    first.value.repository,
  );
  if (rewritten === first.value.body) {
    return failed(
      "description-unrewritable",
      `PR #${pr}'s merge would close ${closingRefList(extras)}, but its description has no closing keyword naming ${extras.length === 1 ? "it" : "them"} to rewrite; rewrite the description by hand before marking it Ready`,
    );
  }
  const second = await readPullClosingState(pr, first.value.repository);
  if (!second.ok)
    return failed(
      "forge-unreadable",
      `could not re-read PR #${pr}'s description before rewriting it: ${second.failure.reason}`,
    );
  if (
    second.value.body !== first.value.body ||
    second.value.updatedAt !== first.value.updatedAt
  )
    return failed(
      "description-moved",
      `PR #${pr}'s description was edited while its closing references were checked; run the check again`,
    );
  const still = closingReferencesInText(
    rewritten,
    first.value.repository,
  ).filter((ref) => extras.some((extra) => sameRef(extra, ref)));
  if (still.length > 0)
    return failed(
      "description-unrewritable",
      `PR #${pr}'s description would still name ${closingRefList(
        still.map((ref) => ({
          ...ref,
          label:
            ref.repository === rules.value.repository
              ? `#${ref.number}`
              : `${ref.repository}#${ref.number}`,
        })),
      )} after the rewrite; rewrite it by hand before marking it Ready`,
    );
  const written = await writePullBody(second.value.id, rewritten);
  if (!written.ok)
    return failed(
      "body-write-failed",
      `PR #${pr}'s merge would close ${closingRefList(extras)}, and rewriting its description failed: ${written.failure.reason}`,
    );
  return ok({ extras, rewritten: true });
}
