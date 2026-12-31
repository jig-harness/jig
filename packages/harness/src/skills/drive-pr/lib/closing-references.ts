/**
 * GitHub closes every issue named after a closing keyword anywhere in a pull
 * request's description, including a passing mention in prose
 * (`then closes #123`). The forge records those links as the pull request's
 * `closingIssuesReferences`, so this module reads that connection and compares
 * it with the issues the pull request actually delivers: the issue its branch
 * or a top-level closing trailer names, and the rows of a work-batch
 * inventory. The check reports extra issues for the author to unlink before
 * proceeding.
 */
import { issueOfBranch } from "@jig/protocol/attempt-branch";
import {
  judgedRoot,
  readConfig,
} from "../../../../../../plugin/shared/consumer.ts";
import { KEY_LIST_SEPARATOR } from "../../../../../../plugin/shared/description-text.ts";
import { ghCall } from "../../../../../../plugin/shared/drive/proc.ts";
import { parsePrPolicy } from "../../../../../../plugin/shared/drive/pr-policy.ts";
import { isRecord, valueAt } from "../../../../../../plugin/shared/guards.ts";
import { markdownVisibleTextLines } from "../../../../../../plugin/shared/markdown-text.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { trackerConfigFrom } from "../../../../../../plugin/shared/tracker/config.ts";
import {
  parseRef,
  repoOf,
  slug,
} from "../../../../../../plugin/shared/tracker/github/refs.ts";
import {
  keyFromBranch,
  numberKeys,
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
  readonly body: string;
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
  readonly branchPattern: string;
}

type ClosingFailure =
  | "forge-unreadable"
  | "rules-unreadable"
  | "closing-references-incomplete"
  | "extra-closing-references";

const REPOSITORY_NAME = "[A-Za-z0-9-]+/[A-Za-z0-9._-]+";
const REPOSITORY = new RegExp(`^${REPOSITORY_NAME}$`);
const TARGET = String.raw`(?<![\w&#/])(?:https://github\.com/${REPOSITORY_NAME}/issues/[1-9]\d*|(?:${REPOSITORY_NAME})?#[1-9]\d*)(?![\w/])`;
const TARGET_RE = new RegExp(TARGET, "gi");
const TRAILER_KEYWORD = "(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)";
const BATCH_TABLE =
  /^[ \t]*\|[ \t]*issue[ \t]*\|[ \t]*commits[ \t]*\|[ \t]*what changed[ \t]*\|[ \t]*\n[ \t]*\|[ \t:|-]+\|[ \t]*((?:\n[ \t]*\|[^\n]*)+)/gim;
const BATCH_CELL = /^[ \t]*\|([^|\n]*)\|/gm;

const lowerRepo = (repository: string): string => repository.toLowerCase();

/** The repository's rules from the configuration, or why they cannot be read. */
function closingRulesFor(
  repository: string,
): Outcome<ClosingRules, "rules-unreadable"> {
  try {
    const values = readConfig(judgedRoot());
    const tracker = trackerConfigFrom(values);
    const branchPattern = parsePrPolicy(values).branchName;
    const issueRepository =
      tracker.adapter === "github" && tracker.github.repository !== null
        ? lowerRepo(tracker.github.repository)
        : lowerRepo(repository);
    return ok({
      repository: lowerRepo(repository),
      issueRepository,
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

/** The issue references a description's own closing trailers name. */
function trailerTargets(body: string): string[] {
  const trailer = new RegExp(
    `^[ \\t]*${TRAILER_KEYWORD}(?::[ \\t]*|[ \\t]+)(${TARGET}(?:${KEY_LIST_SEPARATOR}${TARGET})*)[ \\t]*$`,
    "i",
  );
  return topLevelParagraphs(body).flatMap((paragraph) =>
    markdownVisibleTextLines(paragraph).flatMap((line) => {
      const match = trailer.exec(line);
      return match?.[1] === undefined
        ? []
        : Array.from(match[1].matchAll(TARGET_RE), (target) => target[0]);
    }),
  );
}

/** The keys a work-batch inventory table's Issue cells name. */
function batchTargets(body: string): string[] {
  const visible = markdownVisibleTextLines(body).join("\n");
  return Array.from(visible.matchAll(BATCH_TABLE), (table) => table[1] ?? "")
    .flatMap((rows) =>
      Array.from(rows.matchAll(BATCH_CELL), (row) => row[1] ?? ""),
    )
    .flatMap((cell) =>
      Array.from(cell.matchAll(TARGET_RE), (target) => target[0]),
    );
}

/** The issue references the pull request delivers: its own item and a batch's items. */
function ownClosingReferences(
  state: Pick<PullClosingState, "body" | "headRefName" | "repository">,
  rules: ClosingRules,
): ClosingRef[] {
  const branch =
    keyFromBranch(
      state.headRefName,
      numberKeys(rules.issueRepository),
      rules.branchPattern,
    ) ?? issueOfBranch(state.headRefName);
  const tracker = repoOf(rules.issueRepository);
  const local = repoOf(state.repository);
  const refs = [
    ...(branch === undefined ? [] : [parseRef(branch, tracker)]),
    ...[...trailerTargets(state.body), ...batchTargets(state.body)].map(
      (target) => parseRef(target, local),
    ),
  ];
  return refs.flatMap((ref) =>
    ref !== null && Number.isSafeInteger(ref.number)
      ? [{ repository: lowerRepo(slug(ref)), number: ref.number }]
      : [],
  );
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
      body
      headRefName
      closingIssuesReferences(first: 100) {
        pageInfo { hasNextPage }
        nodes { number repository { nameWithOwner } }
      }
    }
  }
}`;

function decodeRepository(
  text: string,
): Outcome<Record<string, unknown>, "forge-unreadable"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failed("forge-unreadable", "the forge returned no JSON");
  }
  if (!isRecord(parsed) || parsed.errors !== undefined)
    return failed(
      "forge-unreadable",
      "the forge refused the closing-references query",
    );
  const repository = valueAt(parsed, "data", "repository");
  return isRecord(repository)
    ? ok(repository)
    : failed("forge-unreadable", "the forge returned no repository");
}

function closingReference(node: unknown): ClosingRef | null {
  const number = valueAt(node, "number");
  const repository = valueAt(node, "repository", "nameWithOwner");
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof repository !== "string" ||
    !REPOSITORY.test(repository)
  )
    return null;
  return { repository: lowerRepo(repository), number };
}

type ClosingReadFailure = "forge-unreadable" | "closing-references-incomplete";

function readClosingLinks(
  links: unknown,
): Outcome<ClosingRef[], ClosingReadFailure> {
  const nodes = valueAt(links, "nodes");
  const pageInfo = valueAt(links, "pageInfo");
  if (!Array.isArray(nodes) || !isRecord(pageInfo))
    return failed(
      "forge-unreadable",
      "the forge returned no closing references",
    );
  if (pageInfo.hasNextPage !== false)
    return failed(
      "closing-references-incomplete",
      "the forge has more closing references than one page; refusing to judge a partial list",
    );
  const closing: ClosingRef[] = [];
  for (const node of nodes) {
    const ref = closingReference(node);
    if (ref === null)
      return failed(
        "forge-unreadable",
        "a closing reference could not be read",
      );
    closing.push(ref);
  }
  return ok(closing);
}

/** Read the pull request's description, branch and forge closing references. */
async function readPullClosingState(
  pr: string,
): Promise<Outcome<PullClosingState, ClosingReadFailure>> {
  const target = await repositorySlug();
  if (!target.ok) return target;
  const { owner, name } = repoOf(target.value);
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
      `the forge read failed (exit ${r.code})${r.stderr.trim() === "" ? "" : `: ${r.stderr.trim().split("\n").at(-1)}`}`,
    );
  const repository = decodeRepository(r.stdout);
  if (!repository.ok) return repository;
  const pull = repository.value.pullRequest;
  if (
    !isRecord(pull) ||
    typeof pull.body !== "string" ||
    typeof pull.headRefName !== "string"
  )
    return failed(
      "forge-unreadable",
      "the forge returned no pull request description",
    );
  const closing = readClosingLinks(pull.closingIssuesReferences);
  if (!closing.ok) return closing;
  const nameWithOwner = repository.value.nameWithOwner;
  return ok({
    body: pull.body,
    headRefName: pull.headRefName,
    repository:
      typeof nameWithOwner === "string" && REPOSITORY.test(nameWithOwner)
        ? nameWithOwner
        : target.value,
    closing: closing.value,
  });
}

/** Require the forge to report only issues delivered by this pull request. */
export async function enforcePullClosingReferences(
  pr: string,
): Promise<Outcome<void, ClosingFailure>> {
  const state = await readPullClosingState(pr);
  if (!state.ok) return state;
  const rules = closingRulesFor(state.value.repository);
  if (!rules.ok) return rules;
  const extras = extraClosingReferences(state.value, rules.value);
  if (extras.length === 0) return ok(undefined);
  return failed(
    "extra-closing-references",
    `PR #${pr}'s merge would close ${extras.map((extra) => extra.label).join(", ")} outside the work it delivers. Remove the unintended closing references and retry`,
  );
}
