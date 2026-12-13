/**
 * Bounded summary-index view and on-demand target/record inspection for a
 * stored steward digest. The full digest stays in SQLite so membership checks,
 * retention and on-demand inspection always see the authoritative snapshot,
 * while default `steward.ts read` stdout stays within a bounded byte budget.
 */
import type { StewardDigest } from "./steward.ts";
import type { UnreportedRun } from "./steward-causes.ts";
import type { StewardTargetEvidence } from "./steward-evidence.ts";

/** Default byte cap for `steward.ts read` stdout (compact JSON). */
export const STEWARD_DIGEST_DEFAULT_MAX_BYTES = 30_000;

const PREVIEW_EXCERPT_CHARS = 280;
const PREVIEW_TAIL_CHARS = 240;
const PREVIEW_PASS_CHARS = 500;
const HISTORY_INLINE_LIMIT = 8;

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** The bytes a value takes on stdout, its newline included. */
function stdoutBytes(value: unknown): number {
  return byteLength(value) + 1;
}

function truncateText(
  text: string,
  maxChars: number,
): {
  text: string;
  truncated: boolean;
} {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, Math.max(0, maxChars - 1))}…`,
    truncated: true,
  };
}

function clipNullable(
  value: string | null,
  maxChars: number,
): { text: string | null; truncated: boolean } {
  if (value === null) return { text: null, truncated: false };
  return truncateText(value, maxChars);
}

function activeTargetSet(digest: StewardDigest): Set<string> {
  const ids: string[] = [
    ...(digest.backlog ?? []).flatMap((m) =>
      m.record ? [m.target, m.record] : [m.target],
    ),
    ...digest.needs.map((n) => n.target),
    ...(digest.framed ?? []).map((f) => f.target),
    ...(digest.unreported ?? []).map((u) => u.target),
    ...digest.drives.map((d) => `PR #${d.number}`),
    ...digest.passes.flatMap((p) => [p.target, p.record]),
    ...(digest.releases ?? []).map((r) => r.target),
    ...(digest.refused ?? []).flatMap((r) =>
      r.kind === "rearm" ? [r.target] : r.targets,
    ),
  ];
  return new Set(ids);
}

function excerptPreview(excerpt: UnreportedRun["excerpt"]): {
  text: string;
  truncated: boolean;
} {
  if ("unavailable" in excerpt)
    return { text: excerpt.unavailable, truncated: false };
  const payload = "diagnostic" in excerpt ? excerpt.diagnostic : excerpt;
  return truncateText(JSON.stringify(payload), PREVIEW_EXCERPT_CHARS);
}

function summarizeUnreported(
  run: UnreportedRun,
  includePreview: boolean,
): Record<string, unknown> {
  const excerptBytes = byteLength(run.excerpt);
  const preview = excerptPreview(run.excerpt);
  const excerptSummary =
    "unavailable" in run.excerpt
      ? run.excerpt
      : {
          untrusted: true,
          kind: "diagnostic" in run.excerpt ? "diagnostic" : "transcript",
          ...("cut" in run.excerpt ? { cut: run.excerpt.cut } : {}),
          // The wrapper's size is its own fact; whether the preview shows it
          // all is the preview's.
          bytes: excerptBytes,
          truncated: preview.truncated,
          inspect: run.record,
          ...(includePreview ? { preview: preview.text } : { hidden: true }),
        };
  const outputSummary = summarizeRunOutput(run, includePreview);
  return {
    record: run.record,
    action: run.action,
    target: run.target,
    endedAt: run.endedAt,
    exit: run.exit,
    result: run.result,
    transcript: run.transcript,
    excerpt: excerptSummary,
    output: outputSummary,
  };
}

function summarizeRunOutput(
  run: UnreportedRun,
  includePreview: boolean,
): Record<string, unknown> | null {
  if (run.output === null) return null;
  const outBytes = Buffer.byteLength(run.output.tail, "utf8");
  const clipped = truncateText(run.output.tail, PREVIEW_TAIL_CHARS);
  const truncated = clipped.truncated || run.output.truncated;
  return {
    untrusted: true,
    bytes: outBytes,
    truncated,
    ...(includePreview ? { preview: clipped.text } : { hidden: true }),
    ...(truncated || !includePreview ? { inspect: run.record } : {}),
  };
}

function summarizeLastPass(
  target: StewardTargetEvidence,
  includePreview: boolean,
): Record<string, unknown> | null {
  if (target.lastPass === null) return null;
  const out = target.lastPass.output;
  const tailBytes = Buffer.byteLength(out.tail, "utf8");
  const clipped = truncateText(out.tail, PREVIEW_TAIL_CHARS);
  const truncated = clipped.truncated || out.truncated === true;
  return {
    record: target.lastPass.record,
    output: {
      untrusted: true,
      ...(includePreview ? { tail: clipped.text } : { hidden: true }),
      bytes: tailBytes,
      truncated,
      ...(out.unavailable !== undefined
        ? { unavailable: out.unavailable }
        : {}),
      ...(truncated || !includePreview ? { inspect: target.target } : {}),
    },
  };
}

function summarizeActiveTarget(
  t: StewardTargetEvidence,
  includePreview: boolean,
  compactChecks: boolean,
): Record<string, unknown> {
  const checks =
    compactChecks && t.checks.ok
      ? {
          ok: true,
          summary: t.checks.value.map((c) => ({
            pr: c.pr,
            head: c.head,
            failing: c.failing.map((f) => f.name),
          })),
          inspect: t.target,
        }
      : t.checks;
  return {
    target: t.target,
    workspace: t.workspace,
    lastPass: summarizeLastPass(t, includePreview),
    ...(t.lastPassUnavailable !== undefined
      ? { lastPassUnavailable: t.lastPassUnavailable }
      : {}),
    pullRequests: t.pullRequests,
    checks,
    ...(t.recovery !== undefined ? { recovery: t.recovery } : {}),
  };
}

function summarizeHistoricalTarget(
  t: StewardTargetEvidence,
): Record<string, unknown> {
  return {
    target: t.target,
    historical: true,
    workspaceOk: t.workspace.ok,
    lastPassRecord: t.lastPass?.record ?? null,
    pullRequestCount: t.pullRequests.ok ? t.pullRequests.value.length : null,
    checkCount: t.checks.ok ? t.checks.value.length : null,
    ...(t.recovery !== undefined ? { recovery: t.recovery } : {}),
    inspect: t.target,
  };
}

function summarizePass(
  pass: StewardDigest["passes"][number],
  maxChars: number,
): Record<string, unknown> {
  const question = clipNullable(pass.question, maxChars);
  const said = clipNullable(pass.said, maxChars);
  const truncated = question.truncated || said.truncated;
  return {
    record: pass.record,
    action: pass.action,
    target: pass.target,
    question: question.text,
    said: said.text,
    ...(truncated ? { truncated: true, inspect: pass.record } : {}),
  };
}

function compactQueueItem(
  issue: StewardDigest["queue"][number],
): Record<string, unknown> {
  return {
    identifier: issue.identifier,
    title: truncateText(issue.title, 120).text,
    priority: issue.priority,
    type: issue.type,
    size: issue.size,
    assignee: issue.assignee,
    createdAt: issue.createdAt,
    labels: issue.labels,
  };
}

interface ViewOptions {
  includePreviews: boolean;
  inlineHistory: number;
  includeHistoricalTargets: boolean;
  compactChecks: boolean;
  compactQueue: boolean;
  passChars: number;
}

function summarizeHistoryField(
  history: readonly unknown[],
  inlineHistory: number,
): unknown {
  const kept = inlineHistory > 0 ? history.slice(-inlineHistory) : [];
  const omitted = history.length - kept.length;
  return omitted > 0
    ? { total: history.length, omitted, recent: kept, inspect: "history" }
    : kept;
}

function summarizeTargetsFields(
  targets: readonly StewardTargetEvidence[],
  active: ReadonlySet<string>,
  opts: ViewOptions,
): Record<string, unknown> {
  const activeList = targets.filter((t) => active.has(t.target));
  const historicalList = targets.filter((t) => !active.has(t.target));
  const summarized = [
    ...activeList.map((t) =>
      summarizeActiveTarget(t, opts.includePreviews, opts.compactChecks),
    ),
    ...(opts.includeHistoricalTargets
      ? historicalList.map(summarizeHistoricalTarget)
      : []),
  ];
  return {
    targets: summarized,
    ...(!opts.includeHistoricalTargets && historicalList.length > 0
      ? { historicalTargets: historicalList.map((t) => t.target) }
      : {}),
  };
}

function buildView(
  digest: StewardDigest,
  opts: ViewOptions,
): Record<string, unknown> {
  const active = activeTargetSet(digest);
  const view: Record<string, unknown> = {
    version: digest.version,
    repo: digest.repo,
    ...(digest.backlog !== undefined ? { backlog: digest.backlog } : {}),
    ...(digest.remit !== undefined ? { remit: digest.remit } : {}),
    drives: digest.drives,
    needs: digest.needs,
    ...(digest.framed !== undefined ? { framed: digest.framed } : {}),
    queue: opts.compactQueue
      ? digest.queue.map(compactQueueItem)
      : digest.queue,
    passes: digest.passes.map((p) => summarizePass(p, opts.passChars)),
    failures: digest.failures,
    load: digest.load,
    ...(digest.history !== undefined
      ? { history: summarizeHistoryField(digest.history, opts.inlineHistory) }
      : {}),
    ...(digest.unreported !== undefined
      ? {
          unreported: digest.unreported.map((run) =>
            summarizeUnreported(run, opts.includePreviews),
          ),
        }
      : {}),
    ...(digest.targets !== undefined
      ? summarizeTargetsFields(digest.targets, active, opts)
      : {}),
    ...(digest.releases !== undefined ? { releases: digest.releases } : {}),
    ...(digest.targetHistoryLimit !== undefined
      ? { targetHistoryLimit: digest.targetHistoryLimit }
      : {}),
    ...(digest.refused !== undefined ? { refused: digest.refused } : {}),
  };
  return view;
}

function trimArrayToFit(
  view: Record<string, unknown>,
  key: string,
  omittedKey: string,
  maxBytes: number,
): void {
  const list = view[key];
  if (!Array.isArray(list) || list.length === 0) return;
  let kept = list.length;
  // One entry stays, so a current item's identifier survives the trim; the
  // omitted ones stay inspectable by the collection's own name.
  while (kept > 1 && stdoutBytes(view) > maxBytes) {
    kept = Math.max(1, Math.floor(kept / 2));
    view[key] = list.slice(0, kept);
    view[omittedKey] = list.length - kept;
  }
}

const STAGES: readonly ViewOptions[] = [
  {
    includePreviews: true,
    inlineHistory: HISTORY_INLINE_LIMIT,
    includeHistoricalTargets: true,
    compactChecks: false,
    compactQueue: false,
    passChars: PREVIEW_PASS_CHARS,
  },
  {
    includePreviews: true,
    inlineHistory: 0,
    includeHistoricalTargets: false,
    compactChecks: false,
    compactQueue: true,
    passChars: 240,
  },
  {
    includePreviews: false,
    inlineHistory: 0,
    includeHistoricalTargets: false,
    compactChecks: true,
    compactQueue: true,
    passChars: 160,
  },
];

const TRIM_ORDER: readonly [string, string][] = [
  ["historicalTargets", "historicalTargetsOmitted"],
  ["failures", "failuresOmitted"],
  ["queue", "queueOmitted"],
  ["targets", "targetsOmitted"],
  ["drives", "drivesOmitted"],
  ["framed", "framedOmitted"],
  ["passes", "passesOmitted"],
  ["unreported", "unreportedOmitted"],
  // Core work is trimmed last, never first.
  ["backlog", "backlogOmitted"],
  ["needs", "needsOmitted"],
  ["releases", "releasesOmitted"],
  ["refused", "refusedOmitted"],
];

/**
 * Produce a bounded summary index of `digest` fitting within `maxBytes` when
 * serialized as compact JSON. Core backlog and decision context stays intact;
 * bulky excerpts, output tails, history rows and non-backlog targets are
 * summarized with `inspect` pointers.
 */
export function summarizeStewardDigest(
  digest: StewardDigest,
  maxBytes = STEWARD_DIGEST_DEFAULT_MAX_BYTES,
): Record<string, unknown> {
  const fullBytes = stdoutBytes(digest);
  let view: Record<string, unknown> = {
    version: digest.version,
    repo: digest.repo,
  };
  for (const stage of STAGES) {
    view = buildView(digest, stage);
    if (stdoutBytes(view) <= maxBytes) break;
  }
  if (stdoutBytes(view) > maxBytes) {
    if ("history" in view) {
      const total = digest.history?.length ?? 0;
      view.history = { total, omitted: total, inspect: "history" };
    }
    for (const [key, omittedKey] of TRIM_ORDER)
      trimArrayToFit(view, key, omittedKey, maxBytes);
  }
  const summaryBytes = stdoutBytes(view);
  const bounded = summaryBytes <= maxBytes;
  if (summaryBytes < fullBytes) {
    const withMeta = {
      ...view,
      _digest: {
        // Whether the payload actually fits, newline included: a bounded
        // payload that does not is reported rather than claimed.
        bounded,
        fullBytes,
        summaryBytes,
        maxBytes,
        inspect: "steward.ts inspect <launch-id> <token> <collection-or-id>",
      },
    };
    // Attached even when it does not fit: a payload over its budget says so
    // rather than hiding the trim that made it nearly fit.
    return withMeta;
  }
  return view;
}

function digestMatchPairs(
  digest: StewardDigest,
  query: string,
): Array<[string, readonly unknown[]]> {
  return [
    [
      "backlog",
      (digest.backlog ?? []).filter(
        (m) => m.target === query || m.record === query,
      ),
    ],
    [
      "unreported",
      (digest.unreported ?? []).filter(
        (u) => u.record === query || u.target === query,
      ),
    ],
    [
      "targets",
      (digest.targets ?? []).filter(
        (t) =>
          t.target === query ||
          t.lastPass?.record === query ||
          t.recovery?.record === query,
      ),
    ],
    [
      "passes",
      digest.passes.filter((p) => p.record === query || p.target === query),
    ],
    ["drives", digest.drives.filter((d) => `PR #${d.number}` === query)],
    ["needs", digest.needs.filter((n) => n.target === query)],
    ["framed", (digest.framed ?? []).filter((f) => f.target === query)],
    ["releases", (digest.releases ?? []).filter((r) => r.target === query)],
    ["queue", digest.queue.filter((q) => q.identifier === query)],
    [
      "refused",
      (digest.refused ?? []).filter((r) =>
        r.kind === "rearm" ? r.target === query : r.targets.includes(query),
      ),
    ],
  ];
}

/** The digest collections a bounded view may have trimmed, by their own names. */
const COLLECTION_KEYS = [
  "backlog",
  "needs",
  "drives",
  "framed",
  "queue",
  "passes",
  "failures",
  "unreported",
  "targets",
  "releases",
  "refused",
  "load",
] as const;

/**
 * Pull full, untruncated details for one target, launch record id, history
 * or omitted collection from the stored digest. Returns `null` when nothing
 * matches.
 */
export function inspectStewardDigest(
  digest: StewardDigest,
  query: string,
): Record<string, unknown> | null {
  if (query === "history") {
    return {
      version: digest.version,
      repo: digest.repo,
      query,
      history: digest.history ?? [],
    };
  }
  if ((COLLECTION_KEYS as readonly string[]).includes(query)) {
    const key = query as (typeof COLLECTION_KEYS)[number];
    return {
      version: digest.version,
      repo: digest.repo,
      query,
      [key]: digest[key] ?? [],
    };
  }
  const matched = Object.fromEntries(
    digestMatchPairs(digest, query).filter(([, list]) => list.length > 0),
  );
  if (Object.keys(matched).length === 0) return null;
  return {
    version: digest.version,
    repo: digest.repo,
    query,
    ...matched,
  };
}
