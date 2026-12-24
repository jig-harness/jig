/**
 * The merge facts every arm keys off, gathered once per run: the pull
 * request's state (merged: the post-merge run; open: a preview; anything
 * else refused), its merge commit and the diff range the merge brought in,
 * the files that range changes and the change areas they touch, the
 * tracker items it names and how it links each (only a closing link moves
 * an item: `links.ts`), the epics it is part of, its
 * `## Out-of-tree follow-ups` steps, and the added lines in the diff that
 * look like temporary scaffolding.
 *
 * The diff range is derived from the merge commit's parents: a squash (one
 * parent) and a merge commit (two) both brought in `<first parent>..<merge>`,
 * and a merge commit's second parent is the branch's own head. A preview's
 * range is the branch since it left the base branch.
 */
import {
  isMapping,
  valueAt,
} from "../../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import type { OutboundFailure } from "../../../../../../plugin/shared/outbound/failure.ts";
import type { RunResult } from "../../../../../../plugin/shared/proc.ts";
import { isoFromMs } from "../../../../../../plugin/shared/time.ts";
import {
  type OutOfTreeSection,
  outOfTreeSteps,
} from "../../../shared/owed-steps.ts";
import { branchPattern } from "../../../shared/pickup/dispatch-section.ts";
import {
  closingKeys,
  mentionedKeys,
  partOfKeys,
  qualifiedClosingKeys,
  referencedKeys,
  referencingKeys,
} from "./work-links.ts";
import { markdownVisibleTextLines } from "../../../../../../plugin/shared/markdown-text.ts";
import { trackerConfigFrom } from "../../../../../../plugin/shared/tracker/config.ts";
import {
  type IssueKeys,
  issueKeysOf,
  keysInBranch,
} from "../../../../../../plugin/shared/tracker/keys.ts";
import { classifyLinks, type ItemLink } from "./links.ts";
import { type ScaffoldingHit, scanAddedLines } from "./scaffolding.ts";

export type Mode = "post-merge" | "preview";

/** The commits the merge brought in, or a preview's branch. */
export interface DiffRange {
  /** `squash` (one parent), `merge-commit` (two or more), or `open` (a preview's branch). */
  kind: "squash" | "merge-commit" | "rebase" | "open";
  /** The commit the change is compared with: the merge's first parent, or where the branch left its base. */
  base: string;
  /** The merge commit, or the branch's head. */
  head: string;
  /** For a merge commit, the branch's head it merged (its second parent). */
  branchHead?: string;
}

/** The change areas the changed files touch, or why they could not be read. */
export type ChangeAreas =
  | {
      known: true;
      seedAreas: string[];
      areas: string[];
      postDeploy: Array<{ area: string; action: unknown }>;
    }
  | { known: false; reason: string };

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];

/** The change areas a resolver's or a validation plan's JSON names; `known: false` with why when `stdout` does not read. */
export function areasFromPlan(stdout: string, by: string): ChangeAreas {
  const parsed = attempt("invalid", by, (): unknown => JSON.parse(stdout));
  if (!parsed.ok || !isMapping(parsed.value))
    return { known: false, reason: `${by} printed no JSON object` };
  const plan = parsed.value;
  if (
    !Array.isArray(plan.seedAreas) ||
    !plan.seedAreas.every((area) => typeof area === "string") ||
    !Array.isArray(plan.areas) ||
    !plan.areas.every((area) => typeof area === "string") ||
    !Array.isArray(plan.postDeploy) ||
    !plan.postDeploy.every(
      (entry) =>
        isMapping(entry) && typeof entry.area === "string" && "action" in entry,
    )
  )
    return {
      known: false,
      reason: `${by} printed JSON without valid seedAreas, areas and postDeploy collections`,
    };
  const postDeploy = plan.postDeploy.map((p) => ({
    area: p.area as string,
    action: p.action,
  }));
  return {
    known: true,
    seedAreas: strings(plan.seedAreas),
    areas: strings(plan.areas),
    postDeploy,
  };
}

export interface Facts {
  schema: 1;
  pr: number;
  url: string;
  title: string;
  mode: Mode;
  remote: string;
  integrationBranch: string;
  /** The branch the follow-up's settings are read from when not `integrationBranch`: an integration branch open to direct pushes keeps the default branch's. */
  policyBranch?: string;
  baseBranch: string;
  headRefName: string;
  headRefOid: string;
  mergeSha: string | null;
  /** When the forge merged it. Absent from a run started before it was read. */
  mergedAt?: string | null;
  range: DiffRange | null;
  changedFiles: string[];
  changeAreas: ChangeAreas;
  /** The first item the merge closes, or `null` when it closes none. */
  item: ClosedItem | null;
  /** Every item the merge closes (a batch closes several): the `links` of kind `closes`, in order. A key only the branch name carries is never one. `item` is the first. */
  items: ClosedItem[];
  /** Every item the pull request names, with how it links it: only `closes` moves an item. Absent from a run started before links were read. */
  links?: ItemLink[];
  /** Whether tracker linkage was read, rather than merely absent. */
  itemRead: boolean;
  /** The epics the description says it is part of. */
  epics: string[];
  outOfTree: OutOfTreeSection;
  labels: string[];
  scaffolding: ScaffoldingHit[];
  /** The commit of the policy branch the follow-up's settings were last read at. */
  policyCommit: string;
  /** What a reader should know about how these facts were read. */
  notes: string[];
}

/** An item the merge closes, and the first source that closes it. */
export interface ClosedItem {
  key: string;
  source: "description" | "title" | "forge";
}

/** An issue the forge records the pull request as closing. */
export interface ForgeClosing {
  number: number;
  /** Its repository, `owner/name`. */
  repository: string;
}

/** What `gh pr view` says of the pull request. */
export interface PrView {
  number: number;
  url: string;
  title: string;
  state: string;
  mergeCommit: { oid: string } | null;
  /** When it merged; `null` before that, absent when the forge does not say. */
  mergedAt?: string | null;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  body: string;
  labels: string[];
  files: string[];
  commits: string[];
  /** The issues the forge records it as closing; `null` when that could not be read. */
  closing: ForgeClosing[] | null;
}

/** The `gh pr view` fields `parsePrView` reads. */
export const PR_VIEW_FIELDS =
  "number,url,title,state,mergeCommit,mergedAt,baseRefName,headRefName,headRefOid,body,labels,files,commits,closingIssuesReferences";

/** The forge's closing references as `gh pr view` prints them, or `null` when they do not read. */
function closingOf(raw: unknown): ForgeClosing[] | null {
  if (!Array.isArray(raw)) return null;
  const read = raw.map((e): ForgeClosing | null => {
    if (!isMapping(e) || typeof e.number !== "number") return null;
    const repo = e.repository;
    if (!isMapping(repo) || typeof repo.name !== "string") return null;
    const owner = isMapping(repo.owner) ? repo.owner.login : undefined;
    return typeof owner === "string"
      ? { number: e.number, repository: `${owner}/${repo.name}` }
      : null;
  });
  return read.every((e): e is ForgeClosing => e !== null) ? read : null;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** `gh pr view --json <PR_VIEW_FIELDS>` output, read; `null` when it is not that. */
export function parsePrView(text: string): PrView | null {
  const parsed = attempt("invalid", "gh pr view's output", (): unknown =>
    JSON.parse(text),
  );
  if (!parsed.ok) return null;
  const raw = parsed.value;
  if (!isMapping(raw) || typeof raw.number !== "number") return null;
  const names = (list: unknown, key: string): string[] =>
    Array.isArray(list)
      ? list.flatMap((e) =>
          isMapping(e) && typeof e[key] === "string" ? [e[key] as string] : [],
        )
      : [];
  const merge = isMapping(raw.mergeCommit) ? str(raw.mergeCommit.oid) : "";
  return {
    number: raw.number,
    url: str(raw.url),
    title: str(raw.title),
    state: str(raw.state),
    mergeCommit: merge === "" ? null : { oid: merge },
    mergedAt: str(raw.mergedAt) || null,
    baseRefName: str(raw.baseRefName),
    headRefName: str(raw.headRefName),
    headRefOid: str(raw.headRefOid),
    body: str(raw.body),
    labels: names(raw.labels, "name"),
    files: names(raw.files, "path"),
    commits: names(raw.commits, "oid"),
    closing: closingOf(raw.closingIssuesReferences),
  };
}

/** The pull request `gh pr view` answered, or how it failed: a rate limit names when it clears. */
export function prViewOf(
  pr: number,
  failure: OutboundFailure | null,
  stdout: string,
): Outcome<PrView, "unreadable" | "rate-limited"> {
  if (failure?.code === "rate-limited")
    return failed(
      "rate-limited",
      `RATE-LIMITED until ${isoFromMs(failure.until ?? 0)}: ${failure.reason}`,
    );
  if (failure !== null)
    return failed(
      "unreadable",
      `PR #${pr} could not be read: ${failure.reason}`,
    );
  const view = parsePrView(stdout);
  return view === null
    ? failed(
        "unreadable",
        `gh pr view ${pr} answered in a form that does not read`,
      )
    : ok(view);
}

export type GitRunner = (args: string[]) => Promise<RunResult>;

const SHA = /^[0-9a-f]{7,64}$/;

/** The range a merge commit brought in, from its parents. */
export async function mergeRange(
  git: GitRunner,
  merge: string,
): Promise<Outcome<DiffRange, "unreadable">> {
  const r = await git(["rev-list", "--parents", "-n", "1", merge]);
  const [self, ...parents] = r.stdout.trim().split(/\s+/);
  if (r.code !== 0 || self === undefined || !SHA.test(self))
    return failed(
      "unreadable",
      `the merge commit ${merge} is not in this clone (git rev-list exited ${r.code})`,
    );
  const [first, second] = parents;
  if (first === undefined)
    return failed(
      "unreadable",
      `the merge commit ${merge} has no parent: it brought in no change of its own`,
    );
  if (second === undefined)
    return ok({ kind: "squash", base: first, head: self });
  return ok({
    kind: "merge-commit",
    base: first,
    head: self,
    branchHead: second,
  });
}

/** A preview's range: the branch's head since it left `baseRef`. */
export async function previewRange(
  git: GitRunner,
  baseRef: string,
  head: string,
): Promise<Outcome<DiffRange, "unreadable">> {
  const r = await git(["merge-base", baseRef, head]);
  const base = r.stdout.trim();
  if (r.code !== 0 || !SHA.test(base))
    return failed(
      "unreadable",
      `cannot tell where ${head} left ${baseRef} (git merge-base exited ${r.code})`,
    );
  return ok({ kind: "open", base, head });
}

/** The files a range changes, by name, each once. */
export async function changedFilesOf(
  git: GitRunner,
  range: DiffRange,
): Promise<Outcome<string[], "unreadable">> {
  const r = await git(["diff", "--name-only", "-z", range.base, range.head]);
  if (r.code !== 0)
    return failed(
      "unreadable",
      `git diff ${range.base} ${range.head} exited ${r.code}`,
    );
  return ok(r.stdout.split("\0").filter((p) => p !== ""));
}

/** The integration branch: `repository.base_branch`, else the remote's HEAD. */
export async function integrationBranchOf(
  values: Record<string, unknown>,
  remote: string,
  git: GitRunner,
): Promise<string | null> {
  const configured = valueAt(values, "repository.base_branch");
  if (typeof configured === "string" && configured !== "") return configured;
  const r = await git([
    "symbolic-ref",
    "--quiet",
    "--short",
    `refs/remotes/${remote}/HEAD`,
  ]);
  const name = r.stdout.trim();
  return r.code === 0 && name.startsWith(`${remote}/`)
    ? name.slice(remote.length + 1)
    : null;
}

/** The remote's default branch, asked of the remote when the clone holds no `refs/remotes/<remote>/HEAD`. */
export async function remoteDefaultBranch(
  remote: string,
  git: GitRunner,
): Promise<string | null> {
  const r = await git(["ls-remote", "--symref", remote, "HEAD"]);
  const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.stdout);
  return r.code === 0 && m?.[1] !== undefined ? m[1] : null;
}

/** The bases a merge may land on: the integration branch and every base `pull_requests.base_rules` names. */
function allowedBases(
  values: Record<string, unknown>,
  integration: string,
): string[] {
  const rules = valueAt(values, "pull_requests.base_rules");
  const bases = Array.isArray(rules)
    ? rules.flatMap((r) =>
        isMapping(r) && typeof r.base === "string" ? [r.base] : [],
      )
    : [];
  return [integration, ...bases.filter((b) => b !== integration)];
}

/** The tracker's key shape, or `null` when the tracker cannot be told. */
function keysOf(values: Record<string, unknown>): IssueKeys | null {
  try {
    return issueKeysOf(trackerConfigFrom(values));
  } catch (error) {
    swallow(error, "the tracker configuration does not read, so no key shape");
    return null;
  }
}

/** The GitHub repository a pull-request URL names, when it is a standard GitHub URL. */
export function repositoryFromPullRequestUrl(url: string): string | undefined {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+\/?$/i.exec(
    url,
  );
  return match?.[1];
}

const BATCH_INVENTORY_HEADER =
  /^\s*\|\s*issue\s*\|\s*commits\s*\|\s*what changed\s*\|\s*$/i;
const BATCH_INVENTORY_SEPARATOR = /^\s*\|[\s:|-]+\|\s*$/;

/** The Issue cells in the consecutive table rows after an inventory header. */
function inventoryIssueCellsAfter(lines: readonly string[]): string[] {
  const issueCells: string[] = [];
  for (const line of lines) {
    if (!/^\s*\|/.test(line)) return issueCells;
    const issue = /^\s*\|\s*([^|]*)\|/.exec(line)?.[1];
    if (issue !== undefined) issueCells.push(issue);
  }
  return issueCells;
}

/** The visible Issue cells from each work-batch inventory table. */
function batchInventoryIssueCells(lines: readonly string[]): string[] {
  return lines.flatMap((line, index) =>
    BATCH_INVENTORY_HEADER.test(line) &&
    BATCH_INVENTORY_SEPARATOR.test(lines[index + 1] ?? "")
      ? inventoryIssueCellsAfter(lines.slice(index + 2))
      : [],
  );
}

/** The keys a work-batch inventory's Issue cells reference: each a member the batch closes. */
function batchInventoryReferenceKeys(
  body: string,
  keys: IssueKeys,
  qualifiedRepository: string | undefined,
  includeBare: boolean,
): string[] {
  return referencedKeys(
    batchInventoryIssueCells(markdownVisibleTextLines(body)).join("\n"),
    keys,
    qualifiedRepository,
    includeBare,
  );
}

/** The keys a text names without implying it closes them: any mention of a key of its own shape, or a referencing phrase for a key shared with pull-request numbers. */
function namedKeys(
  text: string,
  keys: IssueKeys,
  qualifiedRepository: string | undefined,
  readBare: boolean,
): string[] {
  const bare = readBare
    ? keys.sharesPullRequestNumbers
      ? referencingKeys(text, keys)
      : mentionedKeys(text, keys)
    : [];
  const qualified =
    qualifiedRepository === undefined
      ? []
      : referencingKeys(text, keys, qualifiedRepository);
  return [...new Set([...bare, ...qualified])];
}

/** The forge's closing references to the tracker's issues, as keys; `undefined` when the tracker's items are not the forge's issues. */
function forgeClosingKeys(
  keys: IssueKeys,
  issueRepository: string | undefined,
  closing: readonly ForgeClosing[] | null | undefined,
): string[] | null | undefined {
  if (closing === undefined) return undefined;
  // Asked for with no repository to match against: unreadable, never absent.
  if (issueRepository === undefined || closing === null) return null;
  return closing.flatMap((ref) => {
    if (ref.repository.toLowerCase() !== issueRepository.toLowerCase())
      return [];
    const key = keys.normalize(String(ref.number));
    return key === null ? [] : [key];
  });
}

/** A title without its Conventional Commits type (`fix:`, `feat(scope)!:`), which is no closing keyword. */
function titleSummary(title: string): string {
  return title.replace(/^\s*[a-z]+(?:\([^)]*\))?!?:\s*/i, "");
}

/** What `itemOf` reads beyond the description and the branch. */
export interface LinkInputs {
  /** The pull request's title. */
  title?: string;
  /** The forge's closing references; `null` when they could not be read; absent when not asked. */
  forgeClosing?: readonly ForgeClosing[] | null;
  /** Verified epics from the tracker; when given, replaces raw `partOfKeys`. */
  epics?: readonly string[];
  /** Candidate `Part of` keys the tracker confirmed are not issues (e.g. pull requests): no link, whatever names them. */
  nonIssues?: ReadonlySet<string>;
}

/** The keys a description closes: after a closing keyword, on a `Refs` line where the repository links its items so, or in a work-batch inventory. */
function descriptionClosingKeys(
  values: Record<string, unknown>,
  body: string,
  keys: IssueKeys,
  qualifiedRepository: string | undefined,
  readBareLinks: boolean,
): string[] {
  const issueLink = isMapping(values.pull_requests)
    ? values.pull_requests.issue_link
    : undefined;
  return [
    ...new Set([
      ...(readBareLinks ? closingKeys(body, keys) : []),
      ...(qualifiedRepository === undefined
        ? []
        : qualifiedClosingKeys(body, keys, qualifiedRepository)),
      ...(issueLink === "refs"
        ? referencedKeys(body, keys, qualifiedRepository, readBareLinks)
        : []),
      ...batchInventoryReferenceKeys(
        body,
        keys,
        qualifiedRepository,
        readBareLinks,
      ),
    ]),
  ];
}

/** The items the merge names, how it links each, the ones it closes and the epics it is part of. */
export function itemOf(
  values: Record<string, unknown>,
  body: string,
  branch: string,
  pullRequestRepository?: string,
  inputs: LinkInputs = {},
): {
  item: Facts["item"];
  items: Facts["items"];
  links: ItemLink[];
  itemRead: boolean;
  epics: string[];
  note: string | null;
} {
  const keys = keysOf(values);
  if (keys === null)
    return {
      item: null,
      items: [],
      links: [],
      itemRead: false,
      epics: [],
      note: "the tracker's key shape cannot be told from the configuration, so no item is read",
    };
  const tracker = trackerConfigFrom(values);
  const github = tracker.adapter === "github";
  const externalGitHubIssues =
    github &&
    tracker.github.repository !== null &&
    pullRequestRepository !== undefined &&
    tracker.github.repository.toLowerCase() !==
      pullRequestRepository.toLowerCase();
  const qualifiedRepository = github
    ? (tracker.github.repository ?? undefined)
    : undefined;
  const readBareLinks = !externalGitHubIssues;
  const closing = descriptionClosingKeys(
    values,
    body,
    keys,
    qualifiedRepository,
    readBareLinks,
  );
  const title = inputs.title ?? "";
  const parsedEpics = [
    ...new Set([
      ...(readBareLinks ? partOfKeys(body, keys) : []),
      ...(qualifiedRepository === undefined
        ? []
        : partOfKeys(body, keys, qualifiedRepository, false)),
    ]),
  ];
  const epics = inputs.epics === undefined ? parsedEpics : [...inputs.epics];
  const links = classifyLinks({
    descriptionCloses: closing,
    descriptionNames: namedKeys(body, keys, qualifiedRepository, readBareLinks),
    // Of the trackers, only Linear's integration reads a closing keyword in
    // a pull request's title; GitHub and Jira read none there.
    titleCloses:
      tracker.adapter === "linear"
        ? closingKeys(titleSummary(title), keys)
        : [],
    titleNames: namedKeys(title, keys, qualifiedRepository, readBareLinks),
    branch: keysInBranch(branch, keys, branchPattern(values)),
    forgeCloses: github
      ? forgeClosingKeys(
          keys,
          qualifiedRepository ?? pullRequestRepository,
          inputs.forgeClosing,
        )
      : undefined,
    epics,
  }).filter((link) => !inputs.nonIssues?.has(link.key));
  const items: Facts["items"] = links.flatMap((link) => {
    const source = link.closedBy[0];
    return link.kind === "closes" && source !== undefined && source !== "branch"
      ? [{ key: link.key, source }]
      : [];
  });
  return {
    item: items[0] ?? null,
    items,
    links,
    itemRead: true,
    epics,
    note: null,
  };
}

/** What the tracker answered about a candidate epic from `Part of <key>`. */
export type EpicStatus =
  | { status: "epic" }
  | { status: "not-epic" }
  | { status: "not-issue" }
  | { status: "unchecked"; reason: string };

/** Checks with the tracker whether a candidate key from `Part of <key>` is an epic. */
export type EpicChecker = (key: string) => Promise<EpicStatus>;

/** What `gatherFacts` needs from outside. */
export interface FactsDeps {
  view: (pr: number) => Promise<Outcome<PrView, "unreadable" | "rate-limited">>;
  git: GitRunner;
  /** A remote-facing git call (a fetch): bounded by its own deadline. */
  fetch: (args: string[]) => Promise<RunResult>;
  areas: (files: string[]) => Promise<ChangeAreas>;
  /** Checks whether each `Part of <key>` candidate is an epic in the tracker. */
  checkEpic?: EpicChecker;
  values: Record<string, unknown>;
  remote: string;
  policyCommit: string;
}

export type FactsFailure = "unreadable" | "refused" | "rate-limited";

/** A range read, or `null` with its reason added to `notes`. */
function rangeOrNote(
  read: Outcome<DiffRange, "unreadable">,
  notes: string[],
): DiffRange | null {
  if (read.ok) return read.value;
  notes.push(read.failure.reason);
  return null;
}

/** The identity a rebase keeps: a commit's author time and subject. */
async function landedIdentity(
  git: GitRunner,
  args: string[],
): Promise<string[] | null> {
  const r = await git([
    "log",
    "--no-walk=unsorted",
    "--format=%at%x09%s",
    ...args,
  ]);
  return r.code === 0 ? r.stdout.trim().split("\n") : null;
}

/**
 * A multi-commit pull request landed by rebase: the merge's first-parent
 * chain holds one commit per original commit, each with the original's
 * author time and subject.  A squash merge does not: its parent is whatever
 * main held, so the chain fails the comparison and the squash range stays.
 * A comparison that cannot be made is `unreadable`, never a squash: the
 * narrower range would drop the earlier commits' notes and obligations
 * without saying so.
 */
export async function rebaseRange(
  view: PrView,
  merge: string,
  range: DiffRange,
  git: GitRunner,
): Promise<Outcome<DiffRange, "unreadable">> {
  const count = view.commits.length;
  if (range.kind !== "squash" || count < 2) return ok(range);
  if (!view.commits.every((oid) => SHA.test(oid))) return ok(range);
  const unreadable = (what: string) =>
    failed(
      "unreadable",
      `${what} for PR #${view.number}, so a rebase merge cannot be told from a squash`,
    );
  const landed = await git([
    "rev-list",
    "--first-parent",
    "--reverse",
    "-n",
    String(count),
    merge,
  ]);
  if (landed.code !== 0) return unreadable("the merge's history is unreadable");
  const chain = landed.stdout.trim().split("\n");
  if (chain.length !== count) return ok(range);
  const [original, rebased] = await Promise.all([
    landedIdentity(git, view.commits),
    landedIdentity(git, chain),
  ]);
  if (original === null || rebased === null)
    return unreadable("the commits' author times and subjects are unreadable");
  if (original.some((line, i) => line !== rebased[i])) return ok(range);
  // Matching times and subjects do not make the changes the same: `git cherry`
  // marks a commit `-` only when its patch is already in the merge's history.
  const cherry = await git(["cherry", merge, view.commits[count - 1] ?? ""]);
  if (cherry.code !== 0) return unreadable("`git cherry` failed");
  const marks = cherry.stdout.trim().split("\n");
  if (marks.length < count) return ok(range);
  if (!marks.every((line) => line.startsWith("- "))) return ok(range);
  const parent = await git(["rev-parse", `${chain[0]}^`]);
  const base = parent.stdout.trim();
  if (parent.code !== 0 || !SHA.test(base))
    return unreadable("the first landed commit's parent is unreadable");
  return ok({ kind: "rebase", base, head: merge, branchHead: merge });
}

/** The range of a merged pull request, fetching its merge commit when the clone lacks it. */
async function mergedRange(
  view: PrView,
  deps: FactsDeps,
): Promise<Outcome<DiffRange, "unreadable">> {
  const merge = view.mergeCommit?.oid ?? "";
  let read = await mergeRange(deps.git, merge);
  if (!read.ok) {
    await deps.fetch(["fetch", "--no-tags", deps.remote, merge]);
    read = await mergeRange(deps.git, merge);
  }
  if (!read.ok) return read;
  if (read.value.kind === "squash" && view.commits.length >= 2) {
    // The landed commits are compared with the pull request's own, so the
    // clone must hold both; a range narrowed because they are missing would
    // drop the earlier commits' notes and obligations without saying so.
    const missing = async (): Promise<boolean> =>
      (
        await Promise.all(
          view.commits.map((oid) =>
            deps.git(["cat-file", "-e", `${oid}^{commit}`]),
          ),
        )
      ).some((r) => r.code !== 0);
    if (await missing()) {
      await deps.fetch(["fetch", "--no-tags", deps.remote, ...view.commits]);
      if (await missing())
        return failed(
          "unreadable",
          `the commits of PR #${view.number} are not in this clone, so a rebase merge cannot be told from a squash`,
        );
    }
  }
  return rebaseRange(view, merge, read.value, deps.git);
}

/** The range of a merged or open pull request, after fetching its base (and a preview's head). */
async function rangeOf(
  view: PrView,
  mode: Mode,
  deps: FactsDeps,
  notes: string[],
): Promise<DiffRange | null> {
  const baseRef = `${deps.remote}/${view.baseRefName}`;
  const head = mode === "preview" ? [`refs/pull/${view.number}/head`] : [];
  const fetched = await deps.fetch([
    "fetch",
    "--no-tags",
    deps.remote,
    `+refs/heads/${view.baseRefName}:refs/remotes/${baseRef}`,
    ...head,
  ]);
  if (fetched.code !== 0)
    notes.push(
      `git fetch from ${deps.remote} exited ${fetched.code}: the range is read from what the clone already holds`,
    );
  const read =
    mode === "preview"
      ? await previewRange(deps.git, baseRef, view.headRefOid)
      : await mergedRange(view, deps);
  return rangeOrNote(read, notes);
}

/** Whether the pull request lists a file a squash range does not change: the sign of a rebase merge. */
function listsMore(view: PrView, range: DiffRange, files: string[]): boolean {
  const fromRange = new Set(files);
  return range.kind === "squash" && view.files.some((f) => !fromRange.has(f));
}

/** The changed files: the range's, else the pull request's own list. */
async function filesOf(
  view: PrView,
  range: DiffRange | null,
  git: GitRunner,
  notes: string[],
): Promise<string[]> {
  const read =
    range === null
      ? failed("unreadable", "the merge's range could not be read")
      : await changedFilesOf(git, range);
  if (!read.ok) {
    notes.push(read.failure.reason);
    notes.push("the changed files are the pull request's own list");
    return view.files;
  }
  if (range !== null && listsMore(view, range, read.value))
    notes.push(
      "the pull request lists files the merge commit's range does not change: the merge may have rebased several commits, so read the pull request's own diff as well",
    );
  return read.value;
}

/** What a pull request's state makes the run, or why it is refused. */
function modeOf(view: PrView): Outcome<Mode, FactsFailure> {
  if (view.state === "OPEN") return ok("preview");
  if (view.state !== "MERGED")
    return failed(
      "refused",
      `PR #${view.number} is ${view.state.toLowerCase() || "in no state gh names"}, neither merged nor open: there is no merge to follow up`,
    );
  return view.mergeCommit === null
    ? failed(
        "unreadable",
        `PR #${view.number} is merged but names no merge commit`,
      )
    : ok("post-merge");
}

/** Refused unless the pull request's base is one the follow-up settles merges into. */
function baseCheck(
  view: PrView,
  values: Record<string, unknown>,
  integration: string,
): Outcome<true, FactsFailure> {
  const bases = allowedBases(values, integration);
  if (bases.includes(view.baseRefName)) return ok(true);
  const ruled =
    bases.length > 1
      ? ` or a base pull_requests.base_rules names (${bases.slice(1).join(", ")})`
      : "";
  return failed(
    "refused",
    `PR #${view.number} is based on ${view.baseRefName}, not the integration branch ${integration}${ruled}: its merge reaches no branch the follow-up settles`,
  );
}

/** What the tracker says about one candidate epic; a check that is absent or throws leaves it unchecked. */
async function epicStatus(
  key: string,
  checkEpic: EpicChecker | undefined,
): Promise<EpicStatus> {
  if (checkEpic === undefined)
    return { status: "unchecked", reason: "no tracker check was available" };
  try {
    return await checkEpic(key);
  } catch (error) {
    swallow(error, `epic check for ${key} failed`);
    const message = error instanceof Error ? error.message.trim() : "";
    return { status: "unchecked", reason: message || String(error) };
  }
}

/** Check candidate `Part of` keys against the tracker, keeping unchecked ones with a note. */
async function verifyEpics(
  candidates: readonly string[],
  checkEpic: EpicChecker | undefined,
  notes: string[],
): Promise<{ epics: string[]; nonIssues: Set<string> }> {
  const epics: string[] = [];
  const nonIssues = new Set<string>();
  for (const key of candidates) {
    const answer = await epicStatus(key, checkEpic);
    if (answer.status === "not-issue") nonIssues.add(key);
    if (answer.status === "epic" || answer.status === "unchecked")
      epics.push(key);
    if (answer.status === "unchecked")
      notes.push(
        `${key} from Part of was not checked against the tracker (${answer.reason}), so it is kept in epics`,
      );
  }
  return { epics, nonIssues };
}

/** The facts a pull request's description and branch give. */
async function describedFacts(
  view: PrView,
  deps: FactsDeps,
  notes: string[],
): Promise<
  Pick<
    Facts,
    "item" | "items" | "links" | "itemRead" | "epics" | "outOfTree" | "labels"
  >
> {
  const pullRequestRepository = repositoryFromPullRequestUrl(view.url);
  const inputs: LinkInputs = {
    title: view.title,
    forgeClosing: view.closing,
  };
  let resolved = itemOf(
    deps.values,
    view.body,
    view.headRefName,
    pullRequestRepository,
    inputs,
  );
  if (resolved.itemRead && resolved.epics.length > 0) {
    const verified = await verifyEpics(resolved.epics, deps.checkEpic, notes);
    if (
      verified.epics.length !== resolved.epics.length ||
      verified.nonIssues.size > 0
    )
      resolved = itemOf(
        deps.values,
        view.body,
        view.headRefName,
        pullRequestRepository,
        { ...inputs, epics: verified.epics, nonIssues: verified.nonIssues },
      );
  }
  if (resolved.note !== null) notes.push(resolved.note);
  return {
    item: resolved.item,
    items: resolved.items,
    links: resolved.links,
    itemRead: resolved.itemRead,
    epics: resolved.epics,
    outOfTree: outOfTreeSteps(view.body),
    labels: view.labels,
  };
}

/** The facts the range gives: its files, their change areas and the scaffolding it adds. */
async function changeFacts(
  view: PrView,
  mode: Mode,
  deps: FactsDeps,
  notes: string[],
): Promise<
  Pick<Facts, "range" | "changedFiles" | "changeAreas" | "scaffolding">
> {
  const range = await rangeOf(view, mode, deps, notes);
  const changedFiles = await filesOf(view, range, deps.git, notes);
  const scaffolding =
    range === null
      ? []
      : await scanAddedLines(deps.git, range.base, range.head, notes);
  return {
    range,
    changedFiles,
    changeAreas: await deps.areas(changedFiles),
    scaffolding,
  };
}

/** The merge facts of pull request `pr`. */
export async function gatherFacts(
  pr: number,
  integration: string,
  deps: FactsDeps,
): Promise<Outcome<Facts, FactsFailure>> {
  const viewed = await deps.view(pr);
  if (!viewed.ok) return viewed;
  const view = viewed.value;
  const mode = modeOf(view);
  if (!mode.ok) return mode;
  const base = baseCheck(view, deps.values, integration);
  if (!base.ok) return base;
  const notes: string[] = [];
  const changes = await changeFacts(view, mode.value, deps, notes);
  const described = await describedFacts(view, deps, notes);
  return ok({
    schema: 1,
    pr: view.number,
    url: view.url,
    title: view.title,
    mode: mode.value,
    remote: deps.remote,
    integrationBranch: integration,
    baseBranch: view.baseRefName,
    headRefName: view.headRefName,
    headRefOid: view.headRefOid,
    mergeSha: view.mergeCommit?.oid ?? null,
    mergedAt: view.mergedAt ?? null,
    ...changes,
    ...described,
    policyCommit: deps.policyCommit,
    notes,
  });
}
