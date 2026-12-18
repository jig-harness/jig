/**
 * The change probe's forge reads on GitHub (`change-probe.ts`'s
 * `ProbeForge`), through the `gh` command-line client under its deadline.
 *
 * One GraphQL call holds the pull request searches over every repository
 * one credential's run reads, `is:pr repo:a/b repo:c/d …`:
 *
 * - `updated:>=<since>` — the pull requests updated since then, open, merged
 *   or closed: a comment, a review, a label, a push, a merge and a close
 *   each move a pull request's `updatedAt`;
 * - `is:open` — every open pull request's head commit, the state of its
 *   checks (`statusCheckRollup`) and counts in each check state, since a
 *   check that ends does not move `updatedAt` and the aggregate state can
 *   stay while one of several checks ends. Individual check names wait
 *   for the tick's authoritative read.
 *
 * An issue search in the same call covers served pickup repositories.
 * Beside the searches it looks each repository up, so one the run's account
 * cannot see is named (`unseen`) rather than read as a repository where
 * nothing changed: a search leaves such a repository out without an error.
 * A search with more than one page of results is paged in further calls,
 * each holding only the searches that still have pages. GitHub prices each
 * call in its GraphQL points (5,000 an hour), apart from the REST limit; the
 * cost each call reports is returned with what it read, so a probe of one
 * page per search is one call and further pages add calls and points.
 *
 * Each call is a change probe's request (`shared/outbound/probe-share.ts`):
 * the gh path admits it against the forge's hold, the dispatcher's floor and
 * the probe share, and records it under the caller `probe` as
 * `ChangeProbe`, the query's name. A request refused for a rate limit fails
 * carrying that failure, so the probe skips the run and says why.
 *
 * **Which account.** A client may pick its account by the repository a
 * command addresses, as a host serving several people's accounts does. The
 * probe asks which quota owner a run addressing each repository spends
 * (`credential`: the budget's owner, `forgeOwner`, found once a day per
 * repository and shared with the tick) and makes one run per owner
 * (`change-probe-credentials.ts`). A run with a scope carries
 * `GH_REPO=<scope>`, so the client picks that repository's account and the
 * budget admits and records the run under its owner; a run with none, the
 * signed-in account's, names no repository. Every call runs from the home
 * directory, outside every checkout, so no checkout's remote picks for it.
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { ghCall } from "../../skills/drive-pr/scripts/lib/proc.ts";
import { ghRepoEnvFor } from "../../shared/gh-repo-env.ts";
import { probeForgeOwner } from "../../shared/outbound/github-budget.ts";
import { githubToken } from "../../shared/outbound/github-credential.ts";
import type {
  ChangedPr,
  OpenPr,
  ProbeForge,
  ProbeRead,
} from "./change-probe.ts";
import {
  type ProbeCredential,
  SIGNED_IN_ACCOUNT,
} from "./change-probe-credentials.ts";
import { repoTarget } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import { failedBy } from "../../shared/outbound/failure.ts";
import { type GhRun, ghRunFailure } from "../../shared/outbound/github.ts";
import { parseMs } from "../../shared/time.ts";

/** Results per page, GitHub's largest. */
const PAGE = 100;
/** The most pages one search reads: GitHub's search returns 1,000 results at most. */
const MAX_PAGES = 10;
const SLUG = /^[\w.-]+\/[\w.-]+$/;

type Search = "changed" | "open" | "issues";

const UPDATED_FIELDS = "number updatedAt repository { nameWithOwner }";
const FIELDS: Record<Search, string> = {
  changed: UPDATED_FIELDS,
  issues: UPDATED_FIELDS,
  open: "number repository { nameWithOwner } commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 1) { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } }",
};

/** One call's query: the searches still to read, after their cursors, and on the first call each repository's lookup. */
export function probeQuery(
  searches: readonly Search[],
  lookups: readonly string[],
): string {
  const variables = searches
    .map((s) => `$${s}: String!, $${s}After: String`)
    .join(", ");
  const parts = searches.map(
    (s) =>
      `${s}: search(type: ISSUE, query: $${s}, first: ${PAGE}, after: $${s}After) { issueCount pageInfo { hasNextPage endCursor } nodes { ... on ${s === "issues" ? "Issue" : "PullRequest"} { ${FIELDS[s]} } } }`,
  );
  const repos = lookups.map((slug, i) => {
    const [owner, name] = slug.split("/");
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { nameWithOwner }`;
  });
  return `query ChangeProbe(${variables}) { rateLimit { cost remaining } ${[...parts, ...repos].join(" ")} }`;
}

/** The two search strings for `slugs`, the first from `since` (an ISO time to the second). */
export function probeSearches(
  slugs: readonly string[],
  since: string,
  pickups: readonly string[],
): Record<Search, string> {
  const repos = slugs.map((slug) => `repo:${slug}`).join(" ");
  return {
    changed: `is:pr ${repos} updated:>=${since}`,
    open: `is:pr is:open ${repos}`,
    issues: `is:issue ${pickups.map((slug) => `repo:${slug}`).join(" ")} updated:>=${since}`,
  };
}

interface Page {
  cost: number;
  remaining: number | null;
  nodes: Record<Search, unknown[]>;
  next: Partial<Record<Search, string>>;
  unseen: string[];
}

/** A GraphQL error that only says a looked-up repository is not there (or not visible). */
function lookupMiss(error: unknown, lookups: readonly string[]): string | null {
  if (!isRecord(error) || error.type !== "NOT_FOUND") return null;
  const path = Array.isArray(error.path) ? error.path : [];
  const match = path.length === 1 ? /^r(\d+)$/.exec(String(path[0])) : null;
  return match === null ? null : (lookups[Number(match[1])] ?? null);
}

/** The answer's errors: each repository a lookup did not find, or the first other error as a failure. */
function answerErrors(
  errors: unknown,
  lookups: readonly string[],
): Outcome<Set<string>, "unreadable"> {
  const unseen = new Set<string>();
  for (const error of Array.isArray(errors) ? errors : []) {
    const miss = lookupMiss(error, lookups);
    if (miss !== null) {
      unseen.add(miss);
      continue;
    }
    const message =
      isRecord(error) && typeof error.message === "string"
        ? error.message
        : JSON.stringify(error);
    return failed("unreadable", `the forge refused the search: ${message}`);
  }
  return ok(unseen);
}

/** One search's nodes and, when it has a next page, its cursor. */
function searchResult(
  result: unknown,
  search: Search,
): Outcome<{ nodes: unknown[]; next?: string }, "unreadable"> {
  const nodes = isRecord(result) ? result.nodes : undefined;
  const info =
    isRecord(result) && isRecord(result.pageInfo) ? result.pageInfo : null;
  if (!Array.isArray(nodes) || info === null)
    return failed("unreadable", `the ${search} search did not read`);
  const count = isRecord(result) ? result.issueCount : undefined;
  if (typeof count !== "number")
    return failed(
      "unreadable",
      `the ${search} search did not say how many it matched`,
    );
  if (count > MAX_PAGES * PAGE)
    return failed(
      "unreadable",
      `the ${search} search matched ${count} results and GitHub returns at most ${MAX_PAGES * PAGE}`,
    );
  if (info.hasNextPage !== true) return ok({ nodes });
  return typeof info.endCursor === "string"
    ? ok({ nodes, next: info.endCursor })
    : failed(
        "unreadable",
        `the ${search} search has a next page and no cursor`,
      );
}

/** The answer's JSON object, or why it is not one. */
function answerBody(
  stdout: string,
): Outcome<Record<string, unknown>, "unreadable"> {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch (error) {
    return failed("unreadable", "the forge's answer is not JSON", error);
  }
  return isRecord(body)
    ? ok(body)
    : failed("unreadable", "the forge's answer is not an object");
}

/** One answer, read: its searches' nodes and cursors and its repositories not seen; or why it does not read. */
export function readPage(
  stdout: string,
  searches: readonly Search[],
  lookups: readonly string[],
): Outcome<Page, "unreadable"> {
  const body = answerBody(stdout);
  if (!body.ok) return body;
  const unseen = answerErrors(body.value.errors, lookups);
  if (!unseen.ok) return unseen;
  const data = isRecord(body.value.data) ? body.value.data : null;
  if (data === null)
    return failed("unreadable", "the forge's answer holds no data");
  const rate = isRecord(data.rateLimit) ? data.rateLimit : {};
  const page: Page = {
    cost: typeof rate.cost === "number" ? rate.cost : 0,
    remaining: typeof rate.remaining === "number" ? rate.remaining : null,
    nodes: { changed: [], open: [], issues: [] },
    next: {},
    unseen: [],
  };
  for (const search of searches) {
    const result = searchResult(data[search], search);
    if (!result.ok) return result;
    if (
      search === "issues" &&
      result.value.nodes.some((node) => changedPr(node) === null)
    )
      return failed(
        "unreadable",
        "the issue search returned an unreadable issue",
      );
    page.nodes[search] = result.value.nodes;
    if (result.value.next !== undefined) page.next[search] = result.value.next;
  }
  lookups.forEach((slug, i) => {
    if (!isRecord(data[`r${i}`])) unseen.value.add(slug);
  });
  page.unseen = [...unseen.value];
  return ok(page);
}

function slugOf(node: Record<string, unknown>): string | null {
  const repo = isRecord(node.repository) ? node.repository.nameWithOwner : null;
  return typeof repo === "string" && SLUG.test(repo) ? repo : null;
}

/** Read the common fields of an updated pull request or issue. */
export function changedPr(node: unknown): ChangedPr | null {
  if (!isRecord(node)) return null;
  const slug = slugOf(node);
  const { number, updatedAt } = node;
  if (
    slug === null ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof updatedAt !== "string"
  )
    return null;
  return Number.isNaN(parseMs(updatedAt)) ? null : { slug, number, updatedAt };
}

/** An open pull request's head and checks, or `null` for a node that is not one. */
export function openPr(node: unknown): OpenPr | null {
  if (!isRecord(node)) return null;
  const slug = slugOf(node);
  if (slug === null || typeof node.number !== "number") return null;
  const commits = isRecord(node.commits) ? node.commits.nodes : null;
  const head =
    Array.isArray(commits) && isRecord(commits[0]) ? commits[0].commit : null;
  if (!isRecord(head) || typeof head.oid !== "string") return null;
  const roll = isRecord(head.statusCheckRollup) ? head.statusCheckRollup : null;
  const rollup = roll === null ? null : roll.state;
  return {
    slug,
    number: node.number,
    head: head.oid,
    checks: typeof rollup === "string" ? rollup : "NONE",
    detail: checkDigest(roll),
  };
}

/** A string order that does not depend on the locale. */
function byCode(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A digest of summary counts, covering every check without fetching each check's document. */
function checkDigest(roll: Record<string, unknown> | null): string {
  const contexts =
    roll !== null && isRecord(roll.contexts) ? roll.contexts : null;
  if (contexts === null) return "-";
  const lines = ["checkRunCountsByState", "statusContextCountsByState"].flatMap(
    (kind) => {
      const counts = contexts[kind];
      return (Array.isArray(counts) ? counts : []).flatMap((entry) =>
        isRecord(entry) &&
        typeof entry.state === "string" &&
        typeof entry.count === "number"
          ? [`${kind}:${entry.state}=${entry.count}`]
          : [],
      );
    },
  );
  if (lines.length === 0) return "-";
  return createHash("sha256")
    .update(`${contexts.totalCount}\n${lines.sort(byCode).join("\n")}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * A run the budget refused before sending it (the forge's hold, the
 * dispatcher's floor or the probe share) or the forge refused for its rate
 * limit, as a failure carrying that call's `rate-limited` failure, so the
 * probe skips the run and says why; `null` for any other run.
 */
function rateLimited(
  r: GhRun,
): ReturnType<typeof failedBy<"unreadable">> | null {
  const refusal = r.held ?? ghRunFailure(r);
  return refusal?.code === "rate-limited"
    ? failedBy(
        "unreadable",
        refusal,
        `the request was refused: ${refusal.reason}`,
      )
    : null;
}

/** Runs one call, as the account a run addressing `scope` spends; `gh` exits 1 for an answer with errors, which `readPage` still reads. */
async function call(
  searches: readonly Search[],
  lookups: readonly string[],
  strings: Record<Search, string>,
  after: Partial<Record<Search, string>>,
  scope: string | null,
): Promise<Outcome<Page, "unreadable">> {
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${probeQuery(searches, lookups)}`,
  ];
  for (const search of searches) {
    args.push("-f", `${search}=${strings[search]}`);
    const cursor = after[search];
    if (cursor !== undefined) args.push("-f", `${search}After=${cursor}`);
  }
  const r = await ghCall(args, {
    stderr: "pipe",
    env: ghRepoEnvFor(scope),
    cwd: homedir(),
  });
  if (r.spawnFailed)
    return failed("unreadable", `gh did not start: ${r.stderr.trim()}`);
  const limited = rateLimited(r);
  if (limited !== null) return limited;
  const page = readPage(r.stdout, searches, lookups);
  if (page.ok || r.code === 0) return page;
  const tail = r.stderr.trim().split("\n").at(-1) ?? "";
  return failed(
    "unreadable",
    `gh api graphql exited ${r.code}${tail === "" ? "" : `: ${tail}`}`,
  );
}

/** Add one page to what the search has read. */
function gather(read: ProbeRead, page: Page): void {
  read.calls++;
  read.cost += page.cost;
  read.remaining = page.remaining;
  read.unseen.push(...page.unseen);
  for (const pr of [...page.nodes.changed, ...page.nodes.issues].map(changedPr))
    if (pr !== null) read.changed.push(pr);
  for (const pr of page.nodes.open.map(openPr))
    if (pr !== null) read.open.push(pr);
}

/** Every page of the searches, or why one did not read: a read in part is never decided from. */
async function searchForge(
  slugs: readonly string[],
  since: string,
  pickups: readonly string[] = [],
  scope: string | null = null,
): Promise<Outcome<ProbeRead, "unreadable">> {
  const strings = probeSearches(slugs, since, pickups);
  const read: ProbeRead = {
    changed: [],
    open: [],
    unseen: [],
    cost: 0,
    remaining: null,
    calls: 0,
  };
  let searches: Search[] =
    pickups.length === 0 ? ["changed", "open"] : ["changed", "open", "issues"];
  let after: Partial<Record<Search, string>> = {};
  for (let page = 0; searches.length > 0; page++) {
    if (page === MAX_PAGES)
      return failed(
        "unreadable",
        `the search has more than ${MAX_PAGES * PAGE} results`,
      );
    const answer = await call(
      searches,
      page === 0 ? slugs : [],
      strings,
      after,
      scope,
    );
    if (!answer.ok) return answer;
    gather(read, answer.value);
    searches = searches.filter((s) => answer.value.next[s] !== undefined);
    after = answer.value.next;
  }
  return ok(read);
}

/**
 * The quota owner a governed run addressing `slug` spends, as the budget
 * finds it for that run; `null` while the budget is off. Its owner counts as
 * the repository's own only for the stored login, whose account the client
 * may pick per repository, and only once established; a discovery that
 * failed says why, so the report can say the repository was read as the
 * signed-in account.
 */
async function credentialOf(slug: string): Promise<ProbeCredential | null> {
  const env = ghRepoEnvFor(slug);
  const found = await probeForgeOwner(
    ["api", "graphql"],
    env,
    undefined,
    homedir(),
  );
  if (found === undefined) return null;
  const reason = found.discoveryFailure?.reason;
  return {
    owner: found.owner,
    account: found.account ?? SIGNED_IN_ACCOUNT,
    scoped: found.verified === true && githubToken(env) === null,
    ...(reason === undefined ? {} : { lookupFailed: reason }),
  };
}

/** GitHub, through `gh`: the forge the probe reads by default. */
export const githubProbeForge: ProbeForge = {
  async slug(path) {
    try {
      const target = await repoTarget(path);
      return target.ok ? ok(target.value.slug) : target;
    } catch (error) {
      return failed(
        "unreadable",
        error instanceof Error ? error.message : String(error),
      );
    }
  },
  credential: credentialOf,
  search: searchForge,
};
