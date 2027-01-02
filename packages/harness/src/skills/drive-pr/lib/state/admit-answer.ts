/**
 * `drive-state.ts admit-answer`: may this drive decline this finding? The
 * check every script runs before it posts or resolves one, under a driver
 * only (`shared/review-threads/decline-gate.ts`).
 *
 *  - `--kind thread --key ID [--outcome O]`: with `--outcome`, before a reply
 *    is posted; without it, before the thread is resolved, by the outcome
 *    its last qualifying reply carries.
 *  - `--kind finding`: `{ "answers": [{ "fingerprint", "outcome" }] }` on
 *    stdin, every answer of one comment, before it is posted.
 *
 * Exit 0 admits. The caller confirms delivery after the forge write.
 * Exit 7 refuses: nothing
 * may be posted or resolved, and a finding without a ruling that counts is
 * recorded as owed one. The severity is read from the pull request here; no
 * argument states it (`decline-ruling.ts` holds the rule). The verdict is
 * taken inside the state's lock, so a ruling another process records at the
 * same moment is either seen whole or not at all.
 */
import {
  fail,
  printCliErr,
  printCliOut,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  ghRepoEnv,
  helperTimeoutSeconds,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import {
  decodeJson,
  isRecord,
  valueAt,
} from "../../../../../../../plugin/shared/guards.ts";
import { normalizeLogin } from "../../../../../../../plugin/shared/drive/severity-formats.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import {
  currentIso,
  parseMs,
} from "../../../../../../../plugin/shared/time.ts";
import {
  isOutcome,
  openingOutcome,
  PROVISIONAL_MARKER_PRODUCER_ENV,
  qualifyingOutcome,
} from "../../../../shared/drive/outcome.ts";
import { RULING_OWED_EXIT } from "../../../../shared/review-threads/decline-gate.ts";
import { cachedRepoView } from "../gh-conditional.ts";
import { runSummaryFindings } from "../rrc-scripts.ts";
import type { Args } from "./args.ts";
import {
  type DeclineVerdict,
  editedByAnother,
  type FindingFacts,
  judgeDecline,
  needsRuling,
  severityAfterEdit,
  staleContext,
  threadFacts,
} from "./decline-ruling.ts";
import { type DeclineThread, readDeclineThread } from "./decline-thread.ts";
import type { DriveState } from "./schema.ts";
import {
  type DeclineOutcome,
  isDeclineOutcome,
  type RecordedSeverity,
  type SevereDecline,
  settledSevereDecline,
  withoutSevereDeclines,
  withSevereDecline,
} from "./severe-decline-model.ts";
import type { StateStore } from "./store.ts";

type Kind = "thread" | "finding";

/** One decline to judge. */
interface Decline {
  key: string;
  kind: Kind;
  outcome: DeclineOutcome;
  facts: FindingFacts;
  delivered?: boolean;
  evidence?: unknown;
}

interface Refusal extends Decline {
  why: string;
}

/** Whether the ready comment lists a decline of this severity. */
function isListed(
  severity: FindingFacts["severity"],
): severity is RecordedSeverity {
  return needsRuling(severity) || severity === "unknown";
}

/** `s` with what `verdict` leaves on record for `d`. */
function recorded(
  s: DriveState,
  d: Decline,
  verdict: DeclineVerdict,
  at: string,
): DriveState {
  const { severity, url } = d.facts;
  const { key, kind, outcome } = d;
  if (!isListed(severity)) return s;
  const entry = { key, kind, url, severity, outcome };
  if (verdict.admitted) {
    if (
      (s.severeDeclines ?? []).some(
        (e) =>
          e.key === key &&
          e.kind === kind &&
          e.outcome === outcome &&
          e.status === "declined",
      )
    )
      return s;
    const { ruledBy, answerUrl } = verdict;
    return withSevereDecline(
      s,
      {
        ...entry,
        status: "pending",
        ...(ruledBy === undefined ? {} : { ruledBy }),
        ...(answerUrl === undefined ? {} : { answerUrl }),
      },
      at,
    );
  }
  if (s.severeDeclines?.some((e) => e.key === key && e.status === "pending"))
    return s;
  return verdict.owed
    ? withSevereDecline(s, { ...entry, status: "owed" }, at)
    : settledSevereDecline(s, key);
}

/** A provisional reply says that no person decided, so none of their answers admits it either. */
const provisionalVerdict = (d: Decline): DeclineVerdict | null =>
  process.env[PROVISIONAL_MARKER_PRODUCER_ENV] === "1" &&
  needsRuling(d.facts.severity)
    ? {
        admitted: false,
        owed: true,
        why: "no provisional decision closes a severe finding",
      }
    : null;

/** The first check records pending attempts. The last check only reads, under the writer's locks. */
async function judged(
  store: StateStore,
  declines: readonly Decline[],
  checkOnly: boolean,
): Promise<Refusal[]> {
  let refused: Refusal[] = [];
  let proof = "";
  const evaluate = (s: DriveState): DriveState => {
    refused = [];
    const at = currentIso();
    let next = s;
    for (const d of declines.filter((d) => d.delivered))
      next = deliveryRecorded(next, d.kind, [
        { fingerprint: d.key, outcome: d.outcome },
      ]);
    const verdicts = declines
      .filter((d) => !d.delivered)
      .map((d) => ({
        d,
        verdict:
          provisionalVerdict(d) ?? judgeDecline(d.facts, d.key, d.outcome, s),
      }));
    for (const { d, verdict } of verdicts)
      if (!verdict.admitted) refused.push({ ...d, why: verdict.why });
    if (refused.length === 0)
      proof = proofOf(
        declines.map((d) => [d, s.rulings?.find((r) => r.key === d.key)]),
      );
    if (checkOnly) return s;
    // A comment that is refused whole declines nothing: only its owed rulings are recorded.
    for (const { d, verdict } of verdicts)
      if (!verdict.admitted || refused.length === 0)
        next = recorded(next, d, verdict, at);
    return next;
  };
  if (checkOnly) evaluate(store.read().state);
  else await store.update(evaluate);
  if (proof !== "") printCliOut(proof);
  return refused;
}

const proofOf = (evidence: unknown): string =>
  Bun.CryptoHasher.hash("sha256", JSON.stringify(evidence), "hex");

/** What a pass does next, for the findings refused. */
function refusalLines(pr: string, refused: readonly Refusal[]): string[] {
  const [first] = refused;
  const example = JSON.stringify({
    key: first?.key,
    verdict: first?.outcome,
    ruledBy: "arbiter",
    contextAt: "<when you gathered its context, ISO 8601 with a zone>",
    passAnswer: first?.outcome,
  });
  return [
    "A severe review finding is declined only after the review arbiter has ruled; nothing was posted or resolved.",
    ...refused.map(
      (r) =>
        `  - ${r.key} (${r.facts.severity}${r.facts.url === "" ? "" : `, ${r.facts.url}`}): '${r.outcome}' is refused, because ${r.why}.`,
    ),
    ...(refused.some((r) => r.kind === "thread")
      ? [
          "If a thread already has a reply and the ruling calls for a different answer, use reply-to-thread.ts before retrying triage-thread.ts.",
        ]
      : []),
    "Where the ruling is an escalation, a person decides: park the finding (drive-state.ts park --class human-decision), also when the ruling's class is 'escalated'.",
    "Hand every other finding to the review arbiter (references/round-triage.md § 3), record its ruling, and answer as it rules:",
    `  drive-state.ts rule ${pr}   with stdin: ${example}`,
    'Without subagents, rule yourself by the arbiter\'s own instructions and say so with "ruledBy": "session".',
    "If nobody can rule, leave the finding open and park it for a person (drive-state.ts park --class human-decision).",
  ];
}

function answered(pr: string, refused: readonly Refusal[]): number {
  if (refused.length === 0) return 0;
  for (const line of refusalLines(pr, refused)) printCliErr(line);
  return RULING_OWED_EXIT;
}

/** The outcome of the last reply that carries one: the answer a resolve completes. */
function standingOutcome(thread: DeclineThread): string | null {
  const viewer = thread.viewer.toLowerCase();
  const reply = thread.comments
    .slice(1)
    .findLast(
      (c) =>
        (c.person === true || c.login.toLowerCase() === viewer) &&
        (qualifyingOutcome(c.body) !== null ||
          isDeclineOutcome(openingOutcome(c.body))),
    );
  if (reply === undefined) return null;
  if (editedByAnother(reply))
    fail(
      RULING_OWED_EXIT,
      "admit-answer: another login edited the standing answer.",
    );
  return openingOutcome(reply.body) ?? null;
}

/** Another answer stands on `key`: an earlier refused or admitted decline is over. */
async function dropDecline(store: StateStore, key: string): Promise<void> {
  if ((store.read().state.severeDeclines ?? []).some((e) => e.key === key))
    await store.update((s) => withoutSevereDeclines(s, [key]));
}

async function threadInDriveRepo(repo: string): Promise<boolean> {
  const drive = await cachedRepoView(
    ["--json", "nameWithOwner", "--jq", ".nameWithOwner"],
    {
      cwd: process.env.DRIVE_PR_WORKTREE || process.cwd(),
      env: ghRepoEnv(),
    },
  );
  return (
    drive.code === 0 && drive.stdout.trim().toLowerCase() === repo.toLowerCase()
  );
}

async function assertThreadScope(
  thread: DeclineThread,
  pr: string,
  key: string,
): Promise<void> {
  if (String(thread.pr) === pr && (await threadInDriveRepo(thread.repo)))
    return;
  fail(
    RULING_OWED_EXIT,
    `admit-answer: ${key} is on pull request #${thread.pr} in ${thread.repo}, outside this drive of #${pr}. A ruling counts for one finding in one drive.`,
  );
}

async function readScopedThread(pr: string, key: string) {
  const thread = await readDeclineThread(key);
  await assertThreadScope(thread, pr, key);
  return thread;
}

async function admitThread(
  store: StateStore,
  pr: string,
  a: Args,
  checkOnly: boolean,
): Promise<number> {
  const thread = await readScopedThread(pr, a.key);
  if (thread.state !== "OPEN")
    fail(5, `admit-answer: owning PR #${pr} is ${thread.state}.`);
  const outcome = a.outcome === "" ? standingOutcome(thread) : a.outcome;
  if (!isDeclineOutcome(outcome)) {
    if (!checkOnly && outcome !== null) await dropDecline(store, a.key);
    printCliOut(proofOf(thread));
    return 0;
  }
  const facts = threadFacts(thread.comments);
  const evidence = [thread.viewer, thread.resolved];
  const refused = await judged(
    store,
    [{ key: a.key, kind: "thread", outcome, facts, evidence }],
    checkOnly,
  );
  return answered(pr, refused);
}

interface SummaryAnswer {
  fingerprint: string;
  outcome: string;
}

function isSummaryAnswer(v: unknown): v is SummaryAnswer {
  return (
    isRecord(v) &&
    typeof v.fingerprint === "string" &&
    v.fingerprint !== "" &&
    isOutcome(v.outcome)
  );
}

function isAnswers(v: unknown): v is { answers: SummaryAnswer[] } {
  return (
    isRecord(v) && Array.isArray(v.answers) && v.answers.every(isSummaryAnswer)
  );
}

interface ListedFinding {
  fingerprint: string;
  reviewer?: unknown;
  source?: unknown;
  severity?: unknown;
  addressed?: unknown;
  answerOutcome?: unknown;
}

function isListing(v: unknown): v is {
  findings: ListedFinding[];
  ignoredBacklog?: ListedFinding[];
  declineSince?: unknown;
  declineEdited: boolean;
  declineReviews: Record<string, unknown>;
  stickyUrl?: unknown;
  declineContext?: unknown;
} {
  return (
    isRecord(v) &&
    typeof v.declineContext === "string" &&
    typeof v.declineEdited === "boolean" &&
    isRecord(v.declineReviews) &&
    [v.findings, v.ignoredBacklog].every(
      (l) =>
        Array.isArray(l) &&
        l.every(
          (f) =>
            isRecord(f) &&
            typeof f.fingerprint === "string" &&
            typeof f.severity === "string",
        ),
    )
  );
}

const RECORDED: ReadonlySet<unknown> = new Set([
  "blocker",
  "high",
  "medium",
  "low",
]);

/** What a finding's source states: its severity, and when that text or a person's word was last written. */
function sourceEvidence(
  report: {
    declineSince?: unknown;
    declineEdited: boolean;
    declineReviews: Record<string, unknown>;
  },
  finding: ListedFinding,
): Pick<FindingFacts, "severity" | "since"> {
  const source =
    finding.source === "review-body"
      ? report.declineReviews[normalizeLogin(String(finding.reviewer ?? ""))]
      : { since: report.declineSince, edited: report.declineEdited };
  const since = valueAt(source, "since");
  return {
    severity: severityAfterEdit(
      severityFrom(finding),
      valueAt(source, "edited") === true,
    ),
    since: typeof since === "number" ? since : Number.POSITIVE_INFINITY,
  };
}

/** The facts of each fingerprint, by the severity the reviewer's summary states. */
async function readFindingFacts(
  pr: string,
  fingerprints: readonly string[],
): Promise<
  Map<string, FindingFacts & { answerOutcome: unknown; evidence: unknown }>
> {
  const r = await runSummaryFindings([pr, "--decline-evidence"], {
    stderr: "inherit",
    timeoutSec: helperTimeoutSeconds(),
  });
  if (r.code !== 0)
    fail(
      1,
      `drive-state.ts: could not read PR #${pr}'s summary findings, so their severity is unknown to this check; nothing was answered. Retry once they read.`,
    );
  const report = decodeJson(r.stdout, isListing, "the summary findings");
  const url = typeof report.stickyUrl === "string" ? report.stickyUrl : "";
  const all = [
    ...report.findings,
    ...(report.ignoredBacklog ?? []).map((finding) => ({
      ...finding,
      source: "backlog",
    })),
  ];
  return new Map(
    fingerprints.flatMap((key) => {
      const found = all
        .filter((f) => f.fingerprint === key)
        .map((f) => ({ ...f, ...sourceEvidence(report, f) }));
      const finding = found.find((f) => needsRuling(f.severity)) ?? found[0];
      if (finding === undefined) return [];
      return [
        [
          key,
          {
            severity: finding.severity,
            since: finding.since,
            url,
            comments: [],
            evidence: [report.declineContext, finding],
            answerOutcome:
              finding.addressed === true ? finding.answerOutcome : undefined,
          },
        ],
      ];
    }),
  );
}

/** Whether the current forge context allows a recorded ruling to settle this refusal. */
export async function freshRulingContext(
  pr: string,
  owed: SevereDecline,
  contextAt: string,
): Promise<boolean> {
  try {
    const facts =
      owed.kind === "thread"
        ? threadFacts((await readScopedThread(pr, owed.key)).comments)
        : (await readFindingFacts(pr, [owed.key])).get(owed.key);
    return (
      facts !== undefined &&
      needsRuling(facts.severity) &&
      staleContext(facts, parseMs(contextAt)) === null
    );
  } catch (error) {
    swallow(
      error,
      "could not recheck the finding for a ruling; keep the refusal",
    );
    return false;
  }
}

function severityFrom(f: ListedFinding | undefined): FindingFacts["severity"] {
  return RECORDED.has(f?.severity)
    ? (f?.severity as FindingFacts["severity"])
    : "unknown";
}

/** `admit-answer --kind finding`: the answers of one comment, all or none. */
async function admitFindings(
  store: StateStore,
  pr: string,
  raw: string,
  checkOnly: boolean,
): Promise<number> {
  const { answers } = decodeJson(raw, isAnswers, "admit-answer's stdin");
  const declined = answers.flatMap(({ fingerprint: key, outcome }) =>
    isDeclineOutcome(outcome) ? [{ key, outcome }] : [],
  );
  if (declined.length === 0) return 0;
  const facts = await readFindingFacts(
    pr,
    declined.map((d) => d.key),
  );
  const pending = declined.map((d) => {
    const read = facts.get(d.key);
    if (read === undefined)
      fail(
        RULING_OWED_EXIT,
        `admit-answer: ${d.key} is missing from PR #${pr}'s summary findings.`,
      );
    return {
      ...d,
      kind: "finding" as const,
      facts: read,
      delivered: read.answerOutcome === d.outcome,
    };
  });
  return answered(pr, await judged(store, pending, checkOnly));
}

async function standingThreadOutcome(pr: string, key: string) {
  return standingOutcome(await readScopedThread(pr, key));
}

/** A pending write is confirmed only by a matching answer still on its pull request. */
export async function reconcileDeclines(
  pr: string,
  entries: readonly SevereDecline[],
): Promise<SevereDecline[]> {
  const keys = entries
    .filter((e) => e.status === "pending" && e.kind === "finding")
    .map((e) => e.key);
  const summary = keys.length
    ? await readFindingFacts(pr, keys).catch(() => undefined)
    : undefined;
  const checked = [...entries];
  for (const [i, e] of checked.entries()) {
    if (e.status !== "pending") continue;
    const standing =
      e.kind === "thread"
        ? await standingThreadOutcome(pr, e.key).catch(() => null)
        : summary?.get(e.key)?.answerOutcome;
    if (standing === e.outcome) checked[i] = { ...e, status: "declined" };
  }
  return checked;
}

/** Promote only the matching admitted attempt, after a write or forge reconciliation. */
function deliveryRecorded(
  state: DriveState,
  kind: Kind,
  answers: readonly SummaryAnswer[],
): DriveState {
  const entries = state.severeDeclines;
  if (entries === undefined) return state;
  return {
    ...state,
    severeDeclines: entries.flatMap((entry) => {
      const answer = answers.find((a) => a.fingerprint === entry.key);
      if (entry.kind !== kind || answer === undefined) return [entry];
      if (!isDeclineOutcome(answer.outcome)) return [];
      return entry.status === "pending" && entry.outcome === answer.outcome
        ? [{ ...entry, status: "declined" }]
        : [entry];
    }),
  };
}

async function confirmAnswer(
  store: StateStore,
  pr: string,
  a: Args,
  stdin: () => Promise<string>,
): Promise<number> {
  if (!store.read().state.severeDeclines?.length) return 0;
  if (a.kind === "posted-finding") {
    const { answers } = decodeJson(
      await stdin(),
      isAnswers,
      "posted summary answers",
    );
    await store.update((s) => deliveryRecorded(s, "finding", answers));
  } else {
    const outcome = a.outcome || (await standingThreadOutcome(pr, a.key));
    if (isDeclineOutcome(outcome))
      await store.update((s) =>
        deliveryRecorded(s, "thread", [{ fingerprint: a.key, outcome }]),
      );
  }
  return 0;
}

export async function admitAnswer(
  store: StateStore,
  pr: string,
  a: Args,
  stdin: () => Promise<string>,
  checkOnly = false,
): Promise<number> {
  if (!checkOnly && (a.kind === "posted-thread" || a.kind === "posted-finding"))
    return confirmAnswer(store, pr, a, stdin);
  if (a.kind === "finding")
    return admitFindings(store, pr, await stdin(), checkOnly);
  if (a.kind !== "thread")
    fail(2, `admit-answer requires --kind thread|finding (got '${a.kind}')`);
  if (a.key === "" || /[\n\r]/.test(a.key))
    fail(2, "admit-answer --kind thread requires --key, one thread node id");
  return admitThread(store, pr, a, checkOnly);
}
