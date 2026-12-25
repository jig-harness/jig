/**
 * The fleet-health sensor's I/O: what it reads off GitHub and the issue
 * tracker, and how it classifies a PR's files with the change-area catalog.
 *
 * Kept apart from `lib/fleet-health.ts` so the core stays pure and pinnable
 * against fixtures. Everything here is a thin, defensive read that either
 * returns what it was asked for or throws with a reason the caller records as a
 * GAP — never a shorter population presented as complete.
 *
 * The tracker is reached through do-item's tracker port (the adapter the
 * consumer names in `issue_tracker.adapter`); the change-area catalog is the
 * consumer's file (`drive.change_areas_catalog`), read through the plugin's
 * one catalog reader (`change-areas-catalog.ts`).
 */

import {
  type DeliveryFact,
  type EpicActivityFact,
  type IssueFact,
  parseIssueRefs,
  type WindowSpec,
} from "./fleet-health.ts";
import { openTracker } from "../../../shared/tracker/index.ts";
import { trackerConfigFrom } from "../../../../../../plugin/shared/tracker/config.ts";
import type {
  IssueComments,
  Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";
import {
  consumerRoot,
  layeredConfig,
} from "../../../../../../plugin/shared/consumer.ts";
import {
  areasOf,
  type ChangeAreaCatalog,
  loadCatalogFile,
} from "../../../../../../plugin/shared/change-areas/change-areas-catalog.ts";
import type { FleetHealthConfig } from "./fleet-health-config.ts";
import { BudgetError, type RestSpendGate } from "./fleet-health-budget.ts";
import { ghCall as realGhCall } from "../../../../../../plugin/shared/drive/proc.ts";
import { pageRows, type RestGet, restGet } from "./fleet-health-reads.ts";

/** The `gh` chokepoint; injectable so the paging and budget logic are testable without a network. */
export type Gh = typeof realGhCall;

import type { Repo } from "./sample.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { newestEpicVerdict } from "../../../shared/epic-closure.ts";
import { isoFromMs, parseMs } from "../../../../../../plugin/shared/time.ts";

// ── GitHub ─────────────────────────────────────────────────────────────────

export interface PrListing {
  number: number;
  title: string;
  body: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  createdAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  /** Last activity of any kind; a listing is ordered by it. */
  updatedAt: string;
}

function parseRestPr(raw: unknown, i: number): PrListing {
  const p = (raw ?? {}) as Record<string, unknown>;
  if (
    typeof p.number !== "number" ||
    !Number.isInteger(p.number) ||
    p.number < 1
  ) {
    throw new Error(`pulls[${i}]: no usable PR number`);
  }
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const at = `pulls[${i}] (#${p.number})`;
  // GitHub sends `body: null` for an empty description; an ABSENT property or
  // any other non-string is a malformed row, never an empty description.
  if (p.body !== null && typeof p.body !== "string") {
    throw new Error(`${at}: body is not a string`);
  }
  const parses = (v: unknown): v is string =>
    typeof v === "string" && Number.isFinite(parseMs(v));
  // `keep` and the window filters compare these as instants: an unparseable
  // value would be dropped or misordered with no gap recorded.
  if (!parses(p.created_at) || !parses(p.updated_at)) {
    throw new Error(`${at}: created_at/updated_at is not a timestamp`);
  }
  // `merged_at`/`closed_at` are null until the event happens; REST always sends
  // the key, so it must be an explicit timestamp or `null` — an ABSENT key is a
  // malformed row, never coerced to null (that turns a merged PR into an
  // unmerged one and overstates the ceremony ratio).
  for (const field of ["merged_at", "closed_at"] as const) {
    const v = p[field];
    if (v !== null && !parses(v)) {
      throw new Error(`${at}: ${field} is not a timestamp`);
    }
  }
  // Only the two states REST defines; anything else is unreadable, not CLOSED.
  if (p.state !== "open" && p.state !== "closed") {
    throw new Error(`${at}: state is not open/closed`);
  }
  const mergedAt = str(p.merged_at) || null;
  const closedAt = str(p.closed_at) || null;
  return {
    number: p.number,
    title: str(p.title),
    body: str(p.body),
    state:
      mergedAt !== null ? "MERGED" : p.state === "open" ? "OPEN" : "CLOSED",
    createdAt: p.created_at,
    mergedAt,
    closedAt,
    updatedAt: p.updated_at,
  };
}

export interface Candidates {
  prs: PrListing[];
  /** True when a listing hit its cap, so the oldest PRs were not read. */
  capped: boolean;
  /**
   * True when the REST floor stopped the walk before its end: `prs` is a
   * prefix of the update-ordered list, so the oldest PRs were not read and the
   * figures built on it are lower bounds.
   */
  floorStopped: boolean;
  /**
   * True when the REST floor refused the closing re-read of page 1: PRs
   * updated while the walk ran may be missing, or kept as the walk read them.
   * With `floorStopped` false the walk itself reached its end.
   */
  rereadStopped?: boolean;
}

/**
 * What a listing did not read, one sentence per bound the report must name.
 * A stopped walk and a refused closing re-read are separate gaps: the first
 * leaves out the oldest PRs, the second the newest updates.
 */
export function listingGaps(c: Candidates, limit: number): string[] {
  const gaps: string[] = [];
  if (c.capped) {
    gaps.push(
      `a PR listing holds more than --limit ${limit}; the oldest were not read, so every figure is a lower bound`,
    );
  }
  if (c.floorStopped) {
    gaps.push(
      "the shared REST budget reached the floor reserved for the other agents during the PR listing, so pull requests deeper in the update-ordered list were not read and every figure is a lower bound",
    );
  }
  if (c.rereadStopped) {
    gaps.push(
      "the shared REST budget reached the floor reserved for the other agents before the PR listing's closing re-read, so pull requests updated during the listing may be missing or out of date and every figure is a lower bound",
    );
  }
  return gaps;
}

/** Pages of 100 read before a listing gives up and reports itself capped. */
const MAX_LIST_PAGES = 25;

/**
 * Charge the REST requests a read here is about to start against the run's
 * spend reserve, and stop before them — never partway — when the charge
 * would spend the floor. A stopped read throws `BudgetError` so the caller
 * records a bound, not a shorter population: a listing stopped at the floor
 * is a prefix, never `capped`-style completion. The charge is settled once
 * the read returns — the transport kills and then witnesses its subprocess
 * dead by then, so a request it sent has reached GitHub and one it never
 * sent never will, and the charge waits for a probe that starts later to
 * leave the ledger — and a read that throws leaves its charge counted, the
 * safe direction. Reads whose requests the run cannot count (the tracker
 * port) take no gate; their callers floor-check between reads instead.
 */
async function chargedRead<R>(
  gate: RestSpendGate | undefined,
  requests: number,
  read: () => Promise<R>,
): Promise<R> {
  if (gate === undefined) return read();
  const charge = await gate.charge(requests);
  if (typeof charge === "string") throw new BudgetError(charge);
  const r = await read();
  charge.settled();
  return r;
}

/**
 * The PRs that could have activity in the window: every PR that existed during
 * it — created before it ended and not closed before it began — read from the
 * REST pulls list ordered by last update, newest first, until the listing falls
 * behind the window.
 *
 * REST rather than `gh pr list --search`, for two measured reasons. GitHub's
 * `closed:` search qualifier was measured not to return a closed-unmerged PR
 * that an `is:pr created:` search does find, so a
 * search-driven listing silently drops exactly the PRs a review carousel that
 * never landed is made of. And a search listing is GraphQL, the budget every
 * agent on this token shares and the sampler needs; REST pulls draw on a
 * separate, larger one.
 *
 * A historical window sees the PRs that existed during it and are still within
 * the page cap of the update-ordered list; one updated only long after the
 * window may sit further down than the cap reaches. The caller says so when
 * `until` is in the past.
 */
export async function listCandidatePrs(
  repo: Repo,
  win: WindowSpec,
  limit: number,
  ghCall: Gh = realGhCall,
  gate?: RestSpendGate,
): Promise<Candidates> {
  const sinceIso = isoFromMs(win.sinceMs);
  const untilIso = isoFromMs(win.untilMs);
  // Keyed by number: the list is paged by position while it is being written to,
  // so a PR created or updated mid-walk shifts every later row down by one and
  // the last row of one page reappears as the first of the next. A duplicate here
  // would double-charge a PR's review rounds to its epic.
  const byNumber = new Map<number, PrListing>();
  let capped = false;
  let floorStopped = false;
  const readPage = async (page: number): Promise<PrListing[]> => {
    // The listing is a REST read too, and its pages are the first thing a run
    // starting at the floor would spend: each page is charged before it is
    // asked for, so the run never spends the floor on its own listing.
    const r = await chargedRead(gate, 1, () =>
      ghCall(
        [
          "api",
          `repos/${repo.owner}/${repo.name}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
        ],
        { stderr: "ignore" },
      ),
    );
    if (r.code !== 0) {
      throw new Error(
        `the REST pulls listing failed on page ${page} (exit ${r.code})`,
      );
    }
    let rows: unknown;
    try {
      rows = JSON.parse(r.stdout);
    } catch {
      throw new Error(
        `the REST pulls listing returned unparsable JSON on page ${page}`,
      );
    }
    if (!Array.isArray(rows)) {
      throw new Error(`the REST pulls listing page ${page} is not an array`);
    }
    return rows.map((row, i) => parseRestPr(row, i));
  };
  // A page the floor refused is `null`: the listing keeps the pages it read
  // and says which read stopped (`floorStopped`, `rereadStopped`), never a
  // shorter population as complete.
  const pageOrStopped = async (page: number): Promise<PrListing[] | null> => {
    try {
      return await readPage(page);
    } catch (err) {
      if (!(err instanceof BudgetError)) throw err;
      return null;
    }
  };
  const keep = (p: PrListing): boolean =>
    p.createdAt < untilIso &&
    // Existed during the window: closed inside or after it, or still open and
    // touched since it began (an old idle open PR is not activity).
    (p.closedAt === null ? p.updatedAt >= sinceIso : p.closedAt >= sinceIso);
  for (let page = 1; ; page++) {
    if (page > MAX_LIST_PAGES) {
      capped = true;
      break;
    }
    const listed = await pageOrStopped(page);
    if (listed === null) {
      floorStopped = true;
      break;
    }
    if (listed.length === 0) break;
    for (const p of listed) if (keep(p)) byNumber.set(p.number, p);
    // Ordered by update time, so the first page ending behind the window ends the walk.
    const oldest = listed[listed.length - 1];
    if (
      listed.length < 100 ||
      (oldest !== undefined && oldest.updatedAt < sinceIso)
    )
      break;
  }
  // Anything updated while the walk was running has moved to the front of the
  // list, behind the page already read: read page 1 again and add what is new.
  // A PR already seen may have been edited or merged meanwhile: the fresher read
  // replaces the retained row. Best-effort: the floor stopping it leaves the
  // walk's own rows as they were, said by `rereadStopped`.
  const reread = await pageOrStopped(1);
  for (const p of reread ?? []) {
    if (!keep(p)) continue;
    const seen = byNumber.get(p.number);
    if (seen === undefined || p.updatedAt > seen.updatedAt)
      byNumber.set(p.number, p);
  }
  // Newest-updated first, like the listing itself: a PR the final reread pulled
  // in sits at the FRONT, so trimming to `limit` must drop the stale tail, not
  // the entries appended last.
  const prs = [...byNumber.values()].sort((a, b) =>
    a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
  );
  if (prs.length > limit) capped = true;
  return {
    prs: prs.slice(0, limit),
    capped,
    floorStopped,
    rereadStopped: reread === null,
  };
}

/**
 * Distinct commits any review was submitted against — a cheap, over-inclusive
 * stand-in for "how many rounds could this PR have", so the expensive GraphQL
 * sample is only spent where it can matter. REST, one request per page read
 * by hand (`gh api --paginate` would spend unbounded pages one charge cannot
 * see): each page is charged against the run's spend reserve before it is
 * asked for, so the read cannot spend the floor, and sent as a conditional
 * request (`fleet-health-reads.ts`), so a page unchanged since an earlier run
 * costs no primary rate limit. `null` when unreadable (the caller then
 * samples to be safe).
 */
export async function fetchReviewedHeads(
  repo: Repo,
  pr: number,
  ghCall: Gh = realGhCall,
  gate?: RestSpendGate,
  get: RestGet = restGet(ghCall),
): Promise<number | null> {
  const repository = `${repo.owner}/${repo.name}`;
  const commits = new Set<string>();
  for (let page = 1; ; page++) {
    const rows = pageRows(
      await chargedRead(gate, 1, () =>
        get(
          `repos/${repository}/pulls/${pr}/reviews?per_page=100&page=${page}`,
          { repository },
        ),
      ),
    );
    if (typeof rows === "string") return null;
    for (const row of rows) {
      // A review with no commit (GitHub sends `null`) is one commit of its own.
      const id = isRecord(row) ? row.commit_id : undefined;
      if (typeof id === "string") commits.add(id);
      else if (id === null) commits.add("null");
      else return null;
    }
    // A short page is the last; a full one may have another behind it.
    if (rows.length < 100) return commits.size;
  }
}

export interface GraphqlBudget {
  remaining: number;
  /** ISO instant the window resets, or a description when GitHub gave none. */
  resetAt: string;
}

/**
 * GitHub's hourly GraphQL budget is shared by every tool and agent on this
 * token, and a sampling run is the single heaviest consumer of it. Read before
 * starting so a run that cannot finish refuses instead of starving everyone
 * else's `gh` calls.
 *
 * Asked of GraphQL ITSELF (`rateLimit { remaining resetAt }`, one point), not of
 * `gh api rate_limit`: measured on this token, the REST endpoint reported 4931
 * remaining while every GraphQL call was refusing with `RATE_LIMIT` and the
 * response header read 0. A budget is only worth gating on when it is read from
 * the resource it describes. An exhausted budget may answer with a `RATE_LIMIT`
 * error rather than a number, which is read as 0 remaining. `null` when the
 * probe cannot be read at all (the caller proceeds and the run's own failures
 * are reported as gaps).
 */
export async function graphqlBudget(
  ghCall: Gh = realGhCall,
): Promise<GraphqlBudget | null> {
  const r = await ghCall(
    ["api", "graphql", "-f", "query={ rateLimit { remaining resetAt } }"],
    { stderr: "ignore" },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const errors = parsed.errors;
  if (
    Array.isArray(errors) &&
    errors.some((e) => isRecord(e) && e.type === "RATE_LIMIT")
  ) {
    return { remaining: 0, resetAt: "the next hourly reset" };
  }
  const limit = isRecord(parsed.data) ? parsed.data.rateLimit : null;
  if (!isRecord(limit) || typeof limit.remaining !== "number") return null;
  return {
    remaining: limit.remaining,
    resetAt:
      typeof limit.resetAt === "string"
        ? limit.resetAt
        : "the next hourly reset",
  };
}

/**
 * The body of any PR, for walking a follow-up chain back past the window:
 * the pull request's REST document, read from the resolved repository (never
 * the working directory's remotes), as one conditional request charged as
 * one before it starts.
 */
export async function fetchPrBody(
  repo: Repo,
  pr: number,
  ghCall: Gh = realGhCall,
  gate?: RestSpendGate,
  get: RestGet = restGet(ghCall),
): Promise<string | null> {
  const repository = `${repo.owner}/${repo.name}`;
  const r = await chargedRead(gate, 1, () =>
    get(`repos/${repository}/pulls/${pr}`, { repository }),
  );
  if (!r.ok) return null;
  try {
    const parsed: unknown = JSON.parse(r.body);
    if (!isRecord(parsed)) return null;
    // null is an empty description; a missing or non-string body is unreadable.
    if (parsed.body === null) return "";
    return typeof parsed.body === "string" ? parsed.body : null;
  } catch {
    return null;
  }
}

export interface PrFileStat {
  path: string;
  additions: number;
  deletions: number;
}

/** GitHub lists at most this many files per PR; a PR at the cap is truncated. */
const GITHUB_FILE_CAP = 3000;

/**
 * One row of a PR's changed-files listing. A count is a whole number by
 * type, so a missing or non-numeric field is refused, never read as 0.
 */
function fileRow(pr: number, row: unknown): PrFileStat {
  const r = isRecord(row) ? row : {};
  const { filename: path, additions, deletions } = r;
  if (
    typeof path !== "string" ||
    path === "" ||
    typeof additions !== "number" ||
    !Number.isInteger(additions) ||
    additions < 0 ||
    typeof deletions !== "number" ||
    !Number.isInteger(deletions) ||
    deletions < 0
  ) {
    throw new Error(`PR #${pr}: unreadable file row ${JSON.stringify(row)}`);
  }
  return { path, additions, deletions };
}

/**
 * A merged PR's changed files with their line counts. Read a page at a time
 * (`gh api --paginate` would spend unbounded pages one charge cannot see):
 * each page is charged against the run's spend reserve before it is asked
 * for, and sent as a conditional request (`fleet-health-reads.ts`). GitHub
 * stops listing a PR's files at `GITHUB_FILE_CAP`, silently; a PR at the cap
 * is a prefix, and the largest PRs are exactly the ones that move the
 * delivery-system share — so it is a failure (reported as a gap), never a
 * figure.
 */
export async function fetchPrFiles(
  repo: Repo,
  pr: number,
  ghCall: Gh = realGhCall,
  gate?: RestSpendGate,
  get: RestGet = restGet(ghCall),
): Promise<PrFileStat[]> {
  const repository = `${repo.owner}/${repo.name}`;
  const out: PrFileStat[] = [];
  for (let page = 1; ; page++) {
    const rows = pageRows(
      await chargedRead(gate, 1, () =>
        get(`repos/${repository}/pulls/${pr}/files?per_page=100&page=${page}`, {
          repository,
        }),
      ),
    );
    if (typeof rows === "string")
      throw new Error(`could not list the files of PR #${pr} (${rows})`);
    for (const row of rows) out.push(fileRow(pr, row));
    // The cap is checked per page, so a listing at it stops before it asks
    // for a page beyond it — and a run cannot spend the floor reaching it.
    if (out.length >= GITHUB_FILE_CAP) {
      throw new Error(
        `PR #${pr} lists ${out.length} files, GitHub's listing limit, so the list is truncated`,
      );
    }
    // A short page is the last; a full one may have another behind it.
    if (rows.length < 100) return out;
  }
}

// ── The change-area catalog ────────────────────────────────────────────────

export interface Classifier {
  /**
   * Does the merged diff touch a product area, and how do its lines split
   * between the delivery system and everything else?
   */
  classify(files: ReadonlyArray<PrFileStat>): {
    productPr: boolean;
    deliveryLines: number;
    totalLines: number;
    unclaimedSkillLines: number;
  };
}

/**
 * Build the classifier from the consumer's catalog. A delivery-system area is
 * one whose own labels carry `labels.delivery_system` — the catalog's own
 * statement, not a second list here — and a product area is one
 * `progress.product_areas` names. Throws when the catalog is not configured
 * or cannot be loaded, or when the config names an area the catalog does not
 * have (a rename would otherwise silently shrink progress).
 */
export async function makeClassifier(
  cfg: FleetHealthConfig,
  load: (path: string) => ChangeAreaCatalog = loadCatalogFile,
): Promise<Classifier> {
  if (cfg.catalogPath === null)
    throw new Error(
      "no change-area catalog is configured (drive.change_areas_catalog in the consumer overlay)",
    );
  const catalog = load(cfg.catalogPath);
  const missing = cfg.progress.productAreas.filter((a) => !catalog.has(a));
  if (missing.length > 0) {
    throw new Error(
      `the fleet-health config names product area(s) the catalog does not have: ${missing.join(", ")}`,
    );
  }
  const product = new Set(cfg.progress.productAreas);
  const deliveryLabel = cfg.labels.deliverySystem;
  const delivery = new Set(
    [...catalog]
      .filter(
        ([, a]) => deliveryLabel !== null && a.labels.includes(deliveryLabel),
      )
      .map(([k]) => k),
  );
  if (deliveryLabel !== null && delivery.size === 0) {
    // A catalog whose labels moved or were renamed would otherwise report a 0%
    // delivery-system share with no gap — which reads as a healthy fleet.
    throw new Error(
      `the change-area catalog names no area with the '${deliveryLabel}' label, so the delivery-system share cannot be derived`,
    );
  }
  return {
    classify(files) {
      let productPr = false;
      let deliveryLines = 0;
      let totalLines = 0;
      let unclaimedSkillLines = 0;
      for (const f of files) {
        const lines = f.additions + f.deletions;
        totalLines += lines;
        let isDelivery = false;
        for (const a of areasOf(f.path, catalog)) {
          if (product.has(a)) productPr = true;
          if (delivery.has(a)) isDelivery = true;
        }
        if (isDelivery) deliveryLines += lines;
        else if (f.path.startsWith(".claude/skills/"))
          unclaimedSkillLines += lines;
      }
      return { productPr, deliveryLines, totalLines, unclaimedSkillLines };
    },
  };
}

export function deliveryFactOf(
  parts: ReadonlyArray<{
    deliveryLines: number;
    totalLines: number;
    unclaimedSkillLines: number;
  }>,
): DeliveryFact {
  return {
    prs: parts.length,
    totalLines: parts.reduce((s, p) => s + p.totalLines, 0),
    deliveryLines: parts.reduce((s, p) => s + p.deliveryLines, 0),
    unclaimedSkillLines: parts.reduce((s, p) => s + p.unclaimedSkillLines, 0),
  };
}

// ── The issue tracker ──────────────────────────────────────────────────────

/** Open the consumer's tracker; throws with a reason. */
export function connectTracker(cfg: FleetHealthConfig): Tracker {
  if (cfg.keys === null)
    throw new Error(
      "the tracker's issue-key shape is unknown (a Linear tracker needs issue_tracker.team), so issue keys cannot be read",
    );
  const root = cfg.root ?? consumerRoot();
  return openTracker(trackerConfigFrom(layeredConfig(root).values), root);
}

/** Issues named by key, keyed by key. A key that resolves to nothing is simply absent. */
export async function fetchIssuesByIds(
  tracker: Tracker,
  ids: ReadonlyArray<string>,
): Promise<Map<string, IssueFact>> {
  return tracker.issuesByKeys(ids);
}

export interface WindowIssues {
  followups: IssueFact[];
  sdlcIssues: IssueFact[];
  completed: IssueFact[];
}

/**
 * The tree-side units: follow-ups and delivery-system issues created, and
 * issues completed, in the window. A label the consumer does not configure
 * is not read (its units are reported as not measured by the caller).
 */
export async function fetchWindowIssues(
  tracker: Tracker,
  win: WindowSpec,
  labels: FleetHealthConfig["labels"],
): Promise<WindowIssues> {
  const none = Promise.resolve([] as IssueFact[]);
  const [followups, sdlcIssues, completed] = await Promise.all([
    labels.followup === null
      ? none
      : tracker.issuesInWindow({ label: labels.followup, createdIn: win }),
    labels.deliverySystem === null
      ? none
      : tracker.issuesInWindow({
          label: labels.deliverySystem,
          createdIn: win,
        }),
    tracker.issuesInWindow({ completedIn: win }),
  ]);
  return { followups, sdlcIssues, completed };
}

/** Enumerate every current started epic and every direct child, not just window activity. */
export async function fetchEpicActivity(
  tracker: Tracker,
  epicLabel: string,
  signal?: AbortSignal,
): Promise<EpicActivityFact[]> {
  return tracker.startedIssueActivity(epicLabel, signal);
}

/**
 * Epics whose NEWEST verdict comment in the window is an accepting one
 * (ACCEPT or ACCEPT-WITH-FOLLOWUPS).
 *
 * Uses `commentsContaining` on `epic-acceptance-verdict` to discover
 * candidates, then reads each candidate epic's full comment history up to
 * `win.untilMs` so an edited metadata-only comment (whose verdict line was
 * removed) or a pre-window verdict edited during the window still enters
 * ordering and cannot be hidden by the substring or `createdIn` filter.
 *
 * A comment edited at or after `win.untilMs` cannot be read back to the body
 * it had inside the window: the tracker keeps no revision, and its current
 * body may have been an accepting verdict then or a rejecting one now. Such
 * an epic is recorded in `gaps` rather than guessed either way.
 */
export async function fetchAcceptedEpics(
  tracker: Tracker,
  win: WindowSpec,
  epicLabel: string,
  gaps: string[] = [],
): Promise<Set<string>> {
  const found = await tracker.commentsContaining({
    text: "epic-acceptance-verdict",
    issueLabel: epicLabel,
    createdIn: win,
  });
  const issues = new Set(found.map((comment) => comment.issue));
  const accepted = new Set<string>();
  for (const issue of issues) {
    const { comments: all } = await tracker.issueComments(issue);
    const upToWindow = all.filter((comment) => {
      const createdMs = parseMs(comment.createdAt);
      return Number.isFinite(createdMs) && createdMs < win.untilMs;
    });
    const editedAfterCutoff = upToWindow.filter((comment) => {
      if (comment.editedAt === undefined || comment.editedAt === null)
        return false;
      const editedMs = parseMs(comment.editedAt);
      return !Number.isFinite(editedMs) || editedMs >= win.untilMs;
    });
    if (editedAfterCutoff.length > 0) {
      gaps.push(
        `epic ${issue}: ${editedAfterCutoff.length} comment(s) edited at or after the window end, so its in-window acceptance cannot be reconstructed from the current bodies (comment ids ${editedAfterCutoff.map((comment) => comment.id ?? "without id").join(", ")})`,
      );
      continue;
    }
    const verdict = newestEpicVerdict(upToWindow, issue);
    if (verdict === "ACCEPT" || verdict === "ACCEPT-WITH-FOLLOWUPS")
      accepted.add(issue);
  }
  return accepted;
}

export type EpicComments = IssueComments;

/** Every comment on one epic (read to the end), and its tracker id for posting. */
export async function fetchEpicComments(
  tracker: Tracker,
  epic: string,
): Promise<EpicComments> {
  return tracker.issueComments(epic);
}

/** Issue keys named by a PR body (re-exported so callers need one import for attribution). */
export { parseIssueRefs };
