/** Bounded forge evidence for the steward; it never authorizes an effect. */
import { isRecord } from "../../shared/guards.ts";
import { failed, ok } from "../../shared/outcome.ts";
import { bodyLinker } from "../../skills/do-item/scripts/lib/linked-pr.ts";
import { ghJson } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import type { ReadRecord } from "./launches.ts";
import type { RepoObservation } from "./tick-observe.ts";
import {
  mentionedKeys,
  workLinks,
} from "../../skills/followup/scripts/lib/work-links.ts";
import type { EvidenceRead, EvidenceRoom } from "./steward-evidence-git.ts";
import { parseMs } from "../../shared/time.ts";

export interface LinkedPullRequest {
  number: number;
  url: string;
  state: string;
  headRefName: string;
  createdAt: string;
  /** Inferred pickup origin from its handoff, workspace branch and creation time; null means unknown, never authority. */
  launch: string | null;
  launchProvenance: "inferred" | "unknown";
}
export interface CheckConclusion {
  conclusion: string | null;
  at?: string;
  url?: string;
}
export interface CheckHistory {
  name: string;
  source?: string;
  head: CheckConclusion[];
  base: CheckConclusion[];
}
export interface CommitChecks {
  head: string;
  base: string | null;
  recentLimit: number;
  truncated: boolean;
  failing: CheckHistory[];
  /** Every failed job on the current head, including one a later retry passed. */
  failures?: CheckHistory[];
}

export interface PullRequestChecks extends CommitChecks {
  pr: number;
  base: string;
}

export type EvidenceJson = (
  args: string[],
  observation: RepoObservation,
  room: EvidenceRoom,
) => Promise<EvidenceRead<unknown>>;

/** Charges each optional forge request before it is issued. */
export type TakeForgeReads = (count: number) => boolean;

async function json(
  args: string[],
  observation: RepoObservation,
  room: EvidenceRoom,
): Promise<EvidenceRead<unknown>> {
  const left = room();
  if (left !== null && left < 1000)
    return failed("unreadable", "the tick has no time to read forge evidence");
  const { path, slug } = observation.opened.repo;
  return ghJson(
    args,
    "the steward's forge evidence",
    path,
    Math.min(10, Math.floor((left ?? 10_000) / 1000)),
    slug,
  );
}

interface ParsedLinkedPr extends LinkedPullRequest {
  body: string;
  closing: ReadonlyArray<{ number: number; repository: string }> | null;
}

function parseLinkedPr(
  p: unknown,
  target: string,
  observation: RepoObservation,
  records: ReadRecord[],
): EvidenceRead<ParsedLinkedPr | null> {
  if (
    !isRecord(p) ||
    !Number.isInteger(p.number) ||
    typeof p.url !== "string" ||
    typeof p.state !== "string" ||
    typeof p.headRefName !== "string" ||
    typeof p.body !== "string" ||
    typeof p.createdAt !== "string"
  )
    return failed(
      "unreadable",
      "the item's pull request listing has unreadable fields",
    );
  if (p.state !== "OPEN" && p.state !== "MERGED") return ok(null);
  const closing = closingReferences(p.closingIssuesReferences);
  if (closing === undefined)
    return failed(
      "unreadable",
      "the pull request's closing references did not read",
    );
  const { repo } = observation.opened;
  const number = Number(p.number);
  const launch =
    records.find(
      (r) =>
        r.record.repo === repo.slug &&
        r.record.action === "pickup" &&
        r.record.item === target &&
        observation.sessions?.ok === true &&
        observation.sessions.workspaces.some(
          (w) =>
            w.path === r.record.workspace?.path &&
            w.branch === p.headRefName &&
            w.prs.includes(number),
        ) &&
        parseMs(p.createdAt as string) >= parseMs(r.record.createdAt) &&
        r.next !== null &&
        r.next !== undefined &&
        "address" in r.next &&
        r.next.address === `drive@${repo.slug}#${number}`,
    )?.record.id ?? null;
  return ok({
    number,
    url: p.url,
    state: p.state,
    headRefName: p.headRefName,
    createdAt: p.createdAt,
    body: p.body,
    closing,
    launch,
    launchProvenance: launch === null ? "unknown" : "inferred",
  });
}

function handoffPrNumbers(
  records: ReadRecord[],
  slug: string,
  target: string,
): Set<number> {
  const drivePattern = new RegExp(`^drive@${escapeRegExp(slug)}#([1-9]\\d*)$`);
  return new Set(
    records
      .flatMap((r) => {
        if (r.record.repo !== slug || r.record.item !== target) return [];
        const next = r.next;
        if (next === null || next === undefined || !("address" in next))
          return [];
        const number = drivePattern.exec(next.address)?.[1];
        return number === undefined ? [] : [number];
      })
      .map(Number),
  );
}

function appendLinkedPr(
  prs: ParsedLinkedPr[],
  p: unknown,
  target: string,
  observation: RepoObservation,
  records: ReadRecord[],
): EvidenceRead<null> {
  const parsed = parseLinkedPr(p, target, observation, records);
  if (!parsed.ok) return parsed;
  if (parsed.value !== null) prs.push(parsed.value);
  return ok(null);
}

async function readHandoffCandidates(
  prs: ParsedLinkedPr[],
  handoffNumbers: ReadonlySet<number>,
  target: string,
  observation: RepoObservation,
  records: ReadRecord[],
  room: EvidenceRoom,
  readJson: EvidenceJson,
  takeForgeReads: TakeForgeReads,
): Promise<EvidenceRead<null>> {
  const { repo } = observation.opened;
  const candidatesToRead = [...handoffNumbers].filter(
    (number) => !prs.some((pr) => pr.number === number),
  );
  for (const number of candidatesToRead) {
    if (!takeForgeReads(1))
      return failed(
        "unreadable",
        "the tick budget has no room for another steward evidence read",
      );
    const candidate = await readJson(
      [
        "pr",
        "view",
        String(number),
        "--repo",
        repo.slug,
        "--json",
        "number,url,state,headRefName,body,createdAt,closingIssuesReferences",
      ],
      observation,
      room,
    );
    if (!candidate.ok) return candidate;
    const appended = appendLinkedPr(
      prs,
      candidate.value,
      target,
      observation,
      records,
    );
    if (!appended.ok) return appended;
  }
  return ok(null);
}

function filterLinkedPrs(
  prs: ParsedLinkedPr[],
  target: string,
  keys: NonNullable<NonNullable<RepoObservation["join"]>["keys"]>,
  branchPattern: NonNullable<RepoObservation["join"]>["branchPattern"],
  observation: RepoObservation,
  handoffNumbers: ReadonlySet<number>,
): LinkedPullRequest[] {
  const { repo } = observation.opened;
  const links = workLinks(prs, {
    keys,
    branchPattern,
    repository: repo.slug,
    issueRepository: observation.tracked.issueRepository,
  });
  const direct = bodyLinker(target, {
    repository: repo.slug,
    keySource: keys.source,
    trackerRepository: observation.tracked.issueRepository ?? undefined,
  });
  const matchMentioned =
    !keys.sharesPullRequestNumbers ||
    observation.tracked.issueRepository?.toLowerCase() ===
      repo.slug.toLowerCase();
  return prs
    .filter(
      (p) =>
        links.itemsOf(p.number)?.includes(target) ||
        direct(p.body) ||
        handoffNumbers.has(p.number) ||
        (matchMentioned && mentionedKeys(p.body, keys).includes(target)),
    )
    .map(({ body: _body, ...p }) => p);
}

export async function linkedPullRequests(
  target: string,
  observation: RepoObservation,
  records: ReadRecord[],
  room: EvidenceRoom,
  readJson: EvidenceJson = json,
  takeForgeReads: TakeForgeReads = () => true,
): Promise<EvidenceRead<LinkedPullRequest[]>> {
  const { repo } = observation.opened;
  const join = observation.join;
  const keys = join?.keys;
  if (!join || !keys)
    return failed("unreadable", "the issue key rules did not read");
  if (!takeForgeReads(1))
    return failed(
      "unreadable",
      "the tick budget has no room for another steward evidence read",
    );
  const read = await readJson(
    [
      "pr",
      "list",
      "--repo",
      repo.slug,
      "--state",
      "all",
      "--search",
      `${JSON.stringify(target)} in:body`,
      "--limit",
      "50",
      "--json",
      "number,url,state,headRefName,body,createdAt,closingIssuesReferences",
    ],
    observation,
    room,
  );
  if (!read.ok) return read;
  if (!Array.isArray(read.value) || read.value.length >= 50)
    return failed(
      "unreadable",
      "the item's pull requests did not read in full (limit 50)",
    );
  const prs: ParsedLinkedPr[] = [];
  for (const p of read.value) {
    const appended = appendLinkedPr(prs, p, target, observation, records);
    if (!appended.ok) return appended;
  }
  // A body search cannot discover a pickup whose branch or recorded handoff
  // carries the item key. Add those bounded, already-known PR candidates.
  const handoffNumbers = handoffPrNumbers(records, repo.slug, target);
  const extra = await readHandoffCandidates(
    prs,
    handoffNumbers,
    target,
    observation,
    records,
    room,
    readJson,
    takeForgeReads,
  );
  if (!extra.ok) return extra;
  return ok(
    filterLinkedPrs(
      prs,
      target,
      keys,
      join.branchPattern,
      observation,
      handoffNumbers,
    ),
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A partial closing-reference connection is unknown, never an empty link set. */
function closingReferences(
  value: unknown,
): ReadonlyArray<{ number: number; repository: string }> | null | undefined {
  if (Array.isArray(value))
    return value.every(
      (reference) =>
        isRecord(reference) &&
        Number.isInteger(reference.number) &&
        isRecord(reference.repository) &&
        (typeof reference.repository.nameWithOwner === "string" ||
          (typeof reference.repository.name === "string" &&
            isRecord(reference.repository.owner) &&
            typeof reference.repository.owner.login === "string")),
    )
      ? value.map((reference) => {
          const row = reference as Record<string, unknown>;
          const repository = row.repository as Record<string, unknown>;
          return {
            number: Number(row.number),
            repository:
              typeof repository.nameWithOwner === "string"
                ? repository.nameWithOwner
                : `${String((repository.owner as Record<string, unknown>).login)}/${String(repository.name)}`,
          };
        })
      : undefined;
  if (
    !isRecord(value) ||
    !Array.isArray(value.nodes) ||
    !isRecord(value.pageInfo)
  )
    return undefined;
  if (value.pageInfo.hasNextPage !== false) return null;
  return closingReferences(value.nodes);
}

interface NamedConclusion extends CheckConclusion {
  name: string;
  source: string;
  started: string;
  id: number | null;
}
function textField(
  row: Record<string, unknown>,
  key: string,
): string | undefined {
  return typeof row[key] === "string" ? row[key] : undefined;
}

function conclusionIdentity(
  row: Record<string, unknown>,
  name: string,
  source: string,
): Pick<NamedConclusion, "name" | "source" | "id"> {
  return { name, source, id: typeof row.id === "number" ? row.id : null };
}

function checkSource(row: Record<string, unknown>): string {
  if (!isRecord(row.app)) return "check:unknown";
  return `check:${String(row.app.id ?? row.app.slug ?? "unknown")}`;
}

function checkRun(row: unknown): NamedConclusion | null {
  if (!isRecord(row) || typeof row.name !== "string") return null;
  if (row.conclusion !== null && typeof row.conclusion !== "string")
    return null;
  const at = textField(row, "completed_at");
  const details = textField(row, "details_url");
  const url =
    details !== undefined &&
    /^https:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/[1-9]\d*(?:\/|$)/.test(
      details,
    )
      ? details
      : textField(row, "html_url");
  return {
    ...conclusionIdentity(row, row.name, checkSource(row)),
    conclusion: row.conclusion,
    started: textField(row, "started_at") ?? at ?? "",
    ...(at === undefined ? {} : { at }),
    ...(url === undefined ? {} : { url }),
  };
}

function commitStatus(row: unknown): NamedConclusion | null {
  if (
    !isRecord(row) ||
    typeof row.context !== "string" ||
    typeof row.state !== "string"
  )
    return null;
  const at = textField(row, "created_at");
  const url = textField(row, "target_url");
  return {
    ...conclusionIdentity(row, row.context, "status"),
    conclusion: row.state,
    started: at ?? "",
    ...(at === undefined ? {} : { at }),
    ...(url === undefined ? {} : { url }),
  };
}

function normalizedConclusions(
  checks: unknown,
  statuses: unknown,
): EvidenceRead<{ rows: NamedConclusion[]; truncated: boolean }> {
  if (
    !isRecord(checks) ||
    !Array.isArray(checks.check_runs) ||
    !Array.isArray(statuses)
  )
    return failed(
      "unreadable",
      "the check history's runs or statuses did not read",
    );
  const runs = checks.check_runs.map(checkRun);
  if (runs.includes(null))
    return failed("unreadable", "a check-run conclusion did not read");
  const states = statuses.map(commitStatus);
  if (states.includes(null))
    return failed("unreadable", "a commit-status conclusion did not read");
  return ok({
    rows: [...runs, ...states].filter(
      (row): row is NamedConclusion => row !== null,
    ),
    truncated: checks.check_runs.length >= 100 || statuses.length >= 100,
  });
}

async function conclusions(
  sha: string,
  observation: RepoObservation,
  room: EvidenceRoom,
  readJson: EvidenceJson,
): Promise<EvidenceRead<{ rows: NamedConclusion[]; truncated: boolean }>> {
  const path = `repos/${observation.opened.repo.slug}/commits/${encodeURIComponent(sha)}`;
  const checks = await readJson(
    ["api", `${path}/check-runs?filter=all&per_page=100`],
    observation,
    room,
  );
  if (!checks.ok) return checks;
  const statuses = await readJson(
    ["api", `${path}/statuses?per_page=100`],
    observation,
    room,
  );
  if (!statuses.ok) return statuses;
  return normalizedConclusions(checks.value, statuses.value);
}

/** The PR view plus both check-run and status listings for its head and base. */
export const STEWARD_CHECK_HISTORY_READS = 5;

/** Both histories are pinned to the exact head and base the PR view read. */
export async function pullRequestChecks(
  pr: number,
  observation: RepoObservation,
  room: EvidenceRoom,
  readJson: EvidenceJson = json,
): Promise<EvidenceRead<PullRequestChecks>> {
  const view = await readJson(
    [
      "pr",
      "view",
      String(pr),
      "--repo",
      observation.opened.repo.slug,
      "--json",
      "headRefOid,baseRefOid",
    ],
    observation,
    room,
  );
  if (!view.ok) return view;
  if (
    !isRecord(view.value) ||
    typeof view.value.headRefOid !== "string" ||
    typeof view.value.baseRefOid !== "string"
  )
    return failed(
      "unreadable",
      "the pull request's head and base did not read",
    );
  const { headRefOid: head, baseRefOid: base } = view.value;
  const checks = await commitChecks(head, base, observation, room, readJson);
  return checks.ok ? ok({ ...checks.value, pr, base }) : checks;
}

/** A releasing commit's check runs and commit statuses. */
export const STEWARD_RELEASE_HISTORY_READS = 2;

/** Other attempts of the releasing commit may establish a failed job's history. */
export function releaseCheckHistory(
  sha: string,
  observation: RepoObservation,
  room: EvidenceRoom,
  readJson: EvidenceJson = json,
): Promise<EvidenceRead<CommitChecks>> {
  return commitChecks(sha, null, observation, room, readJson);
}

async function commitChecks(
  sha: string,
  baseSha: string | null,
  observation: RepoObservation,
  room: EvidenceRoom,
  readJson: EvidenceJson,
): Promise<EvidenceRead<CommitChecks>> {
  const head = await conclusions(sha, observation, room, readJson);
  if (!head.ok) return head;
  const base =
    baseSha === null
      ? ok({ rows: [], truncated: false })
      : await conclusions(baseSha, observation, room, readJson);
  if (!base.ok) return base;
  if (head.value.rows.some((row) => row.started === "" && row.id === null))
    return failed(
      "unreadable",
      "a head check has no timestamp or id to order its attempts",
    );
  const newest = new Map<string, NamedConclusion>();
  for (const row of [...head.value.rows].sort((a, b) =>
    a.id !== null && b.id !== null
      ? b.id - a.id
      : b.started.localeCompare(a.started),
  ))
    if (!newest.has(`${row.source}\0${row.name}`))
      newest.set(`${row.source}\0${row.name}`, row);
  const grouped = [...newest.values()].map((r) => ({
    name: r.name,
    source: r.source,
    head: head.value.rows.filter(
      (x) => x.name === r.name && x.source === r.source,
    ),
    base: base.value.rows.filter(
      (x) => x.name === r.name && x.source === r.source,
    ),
  }));
  const failing = grouped.filter((r) => {
    const latest = newest.get(`${r.source}\0${r.name}`);
    return (
      latest?.conclusion !== null &&
      latest?.conclusion !== undefined &&
      !["success", "neutral", "skipped", "pending"].includes(latest.conclusion)
    );
  });
  const failures = grouped.filter((r) =>
    r.head.some(
      (run) =>
        run.conclusion !== null &&
        !["success", "neutral", "skipped", "pending"].includes(run.conclusion),
    ),
  );
  return ok({
    head: sha,
    base: baseSha,
    recentLimit: 100,
    truncated: head.value.truncated || base.value.truncated,
    failing,
    failures,
  });
}
