/** The immutable comparison and linked tracker facts for a delegated merge. */
import { OVERLAY_RELPATH } from "../../shared/config-layers.ts";
import { isRecord } from "../../shared/guards.ts";
import { Defect, failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { ForgeFacts } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import { ghJson } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import { branchPattern } from "../../skills/do-item/scripts/lib/dispatch-section.ts";
import { secondsLeft, type TickBound } from "./sources/bounded.ts";
import type { Tracked } from "./tick-tracker.ts";
import { mergeItemKeys } from "../../skills/followup/scripts/lib/work-links.ts";

interface MergeFile {
  path: string;
  status: string;
  previousPath?: string;
}

interface Overlay {
  before: string;
  after: string;
}

interface Comparison {
  files: MergeFile[];
  commits: string[];
  changedLines: number;
  overlay?: Overlay;
}

type Read<T> = { ok: true; value: T } | { ok: false; reason: string };

const oid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

type ChangedFile = { file: MergeFile; lines: number };

function fileEntry(entry: unknown): ChangedFile | null {
  if (!isRecord(entry)) return null;
  const {
    filename: path,
    status,
    additions,
    deletions,
    previous_filename: previous,
  } = entry;
  if (
    typeof path !== "string" ||
    typeof status !== "string" ||
    !count(additions) ||
    !count(deletions)
  )
    return null;
  const previousPath = typeof previous === "string" ? previous : undefined;
  if (status === "renamed" && previousPath === undefined) return null;
  return {
    file: {
      path,
      status,
      ...(previousPath === undefined ? {} : { previousPath }),
    },
    lines: additions + deletions,
  };
}

function comparisonFiles(
  raw: unknown,
): Pick<Comparison, "files" | "changedLines"> | null {
  if (!Array.isArray(raw)) return null;
  const files: MergeFile[] = [];
  let changedLines = 0;
  for (const entry of raw) {
    const changed = fileEntry(entry);
    if (changed === null) return null;
    files.push(changed.file);
    changedLines += changed.lines;
  }
  return count(changedLines) ? { files, changedLines } : null;
}

const OVERLAYS = `query DelegatedMergeOverlays(
  $owner: String!, $name: String!, $before: String!, $after: String!
) {
  repository(owner: $owner, name: $name) {
    before: object(expression: $before) { ... on Tree { entry(name: "jig.yaml") { mode object { ... on Blob { text isTruncated } } } } }
    after: object(expression: $after) { ... on Tree { entry(name: "jig.yaml") { mode object { ... on Blob { text isTruncated } } } } }
  }
}`;

function regularBlob(value: unknown): { mode: number; text: string } | null {
  if (!isRecord(value) || !isRecord(value.entry)) return null;
  const { mode, object } = value.entry;
  if (
    (mode !== 0o100644 && mode !== 0o100755) ||
    !isRecord(object) ||
    object.isTruncated !== false ||
    typeof object.text !== "string"
  )
    return null;
  return { mode, text: object.text };
}

async function overlays(
  slug: string,
  before: string,
  after: string,
  bound?: TickBound,
): Promise<Read<Overlay>> {
  const [owner, name] = slug.split("/");
  const answer = await ghJson(
    [
      "api",
      "graphql",
      "-f",
      `query=${OVERLAYS}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-f",
      `before=${before}:.config`,
      "-f",
      `after=${after}:.config`,
    ],
    "the compared dispatch configuration",
    undefined,
    secondsLeft(bound),
    slug,
  );
  if (!answer.ok) return { ok: false, reason: answer.failure.reason };
  if (!isRecord(answer.value) || answer.value.errors !== undefined)
    return {
      ok: false,
      reason: "the compared dispatch configuration did not read completely",
    };
  const { data } = answer.value;
  if (!isRecord(data) || !isRecord(data.repository))
    return {
      ok: false,
      reason: "the compared dispatch configuration did not read completely",
    };
  const left = regularBlob(data.repository.before);
  const right = regularBlob(data.repository.after);
  return left !== null && right !== null && left.mode === right.mode
    ? { ok: true, value: { before: left.text, after: right.text } }
    : {
        ok: false,
        reason:
          "the compared dispatch configuration is not an untruncated regular file with the same mode at both commits",
      };
}

function subjects(raw: unknown, total: unknown, head: string): string[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length !== total)
    return null;
  const last: unknown = raw.at(-1);
  if (!isRecord(last) || last.sha !== head) return null;
  const commits: string[] = [];
  for (const entry of raw) {
    if (
      !isRecord(entry) ||
      !isRecord(entry.commit) ||
      typeof entry.commit.message !== "string"
    )
      return null;
    commits.push(entry.commit.message.split("\n", 1)[0] ?? "");
  }
  return commits;
}

type ComparisonRead = Read<Comparison>;

/** Compare the exact source and base tips. The forge truncates its file list at 300. */
export async function mergeComparison(
  slug: string,
  facts: ForgeFacts,
  base: string,
  bound?: TickBound,
): Promise<ComparisonRead> {
  const size = facts.delegated?.changedFiles ?? 0;
  if (!oid(facts.head) || !oid(base) || size < 1 || size >= 300)
    return {
      ok: false,
      reason:
        "the head, base or file count does not permit a complete comparison",
    };
  const answer = await ghJson(
    ["api", `repos/${slug}/compare/${base}...${facts.head}?per_page=100`],
    "the certified head comparison",
    undefined,
    secondsLeft(bound),
    slug,
  );
  if (!answer.ok) return { ok: false, reason: answer.failure.reason };
  if (!isRecord(answer.value))
    return { ok: false, reason: "the comparison did not read" };
  const { files, commits, total_commits, merge_base_commit } = answer.value;
  const diff = comparisonFiles(files);
  const messages = subjects(commits, total_commits, facts.head);
  const mergeBase = isRecord(merge_base_commit) ? merge_base_commit.sha : null;
  if (
    diff === null ||
    diff.files.length !== size ||
    messages === null ||
    !oid(mergeBase)
  )
    return {
      ok: false,
      reason: "the comparison did not account for every file and commit",
    };
  let overlay: Overlay | undefined;
  if (diff.files.some((f) => f.path === OVERLAY_RELPATH)) {
    const read = await overlays(slug, mergeBase, facts.head, bound);
    if (!read.ok) return read;
    overlay = read.value;
  }
  return {
    ok: true,
    value: {
      ...diff,
      commits: messages,
      ...(overlay === undefined ? {} : { overlay }),
    },
  };
}

export interface MergeTrackerFacts {
  labels: string[];
  size: string | null;
  items: Record<string, ItemEvidence>;
}

/** Read the complete labels, size and workflow state of every linked item. */
export async function mergeItemFacts(
  tracked: Tracked,
  facts: ForgeFacts,
  values: Record<string, unknown>,
  slug: string,
  signal?: AbortSignal,
): Promise<Outcome<MergeTrackerFacts | null, "unreadable">> {
  const { keys, tracker, issueRepository } = tracked;
  const pull = facts.delegated;
  if (pull === undefined || keys === null || tracker === null)
    return failed(
      "unreadable",
      "the pull request links or tracker configuration could not be read",
    );
  const linked = mergeItemKeys(
    {
      number: facts.number,
      url: "",
      headRefName: pull.headBranch,
      body: pull.body,
      closing: pull.closing,
      closingComplete: pull.closingComplete,
    },
    {
      keys,
      issueRepository,
      repository: slug,
      branchPattern: branchPattern(values),
    },
  );
  if (linked === null || linked.length > 10)
    return failed(
      "unreadable",
      "the pull request does not have a complete bounded list of linked tracker items",
    );
  if (linked.length === 0) return ok(null);
  if (tracker.mergeItemEvidence === undefined)
    return failed(
      "unreadable",
      "the configured tracker cannot verify linked item labels and size",
    );
  return readLinkedItems(
    linked,
    tracker.mergeItemEvidence.bind(tracker),
    signal,
  );
}

interface ItemEvidence {
  labels: string[];
  size: string | null;
  state: { id: string; name: string; type: string };
}

type EvidenceReader = (
  key: string,
  signal?: AbortSignal,
) => Promise<ItemEvidence | null>;

async function readItem(
  read: EvidenceReader,
  key: string,
  signal?: AbortSignal,
): Promise<
  Outcome<NonNullable<Awaited<ReturnType<EvidenceReader>>>, "unreadable">
> {
  try {
    const issue = await read(key, signal);
    return issue === null
      ? failed("unreadable", `linked tracker item ${key} could not be found`)
      : ok(issue);
  } catch (error) {
    if (error instanceof Defect) throw error;
    const why = error instanceof Error ? `: ${error.message}` : "";
    return failed(
      "unreadable",
      `linked tracker item ${key} could not be verified${why}`,
      error,
    );
  }
}

async function readLinkedItems(
  linked: string[],
  read: EvidenceReader,
  signal?: AbortSignal,
): Promise<Outcome<MergeTrackerFacts, "unreadable">> {
  const labels = new Set<string>();
  const sizes = new Set<string | null>();
  const items: MergeTrackerFacts["items"] = Object.create(null);
  for (const key of linked) {
    const issue = await readItem(read, key, signal);
    if (!issue.ok) return issue;
    sizes.add(issue.value.size);
    items[key] = {
      ...issue.value,
      labels: [...issue.value.labels].sort((left, right) =>
        left.localeCompare(right),
      ),
    };
    for (const label of issue.value.labels) labels.add(label);
  }
  if (sizes.size > 1)
    return failed(
      "unreadable",
      "linked tracker items do not agree on the size",
    );
  return ok({
    labels: [...labels].sort((left, right) => left.localeCompare(right)),
    size: [...sizes][0] ?? null,
    items,
  });
}
