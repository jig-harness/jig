// Project the delivery measures from a replayed hub database. A measure
// whose inputs are missing, incomplete or disputed is null, never zero.
import type { Database } from "bun:sqlite";
import { isRecord } from "../../lib/record.ts";
import { EVENT_FAMILIES } from "./families.ts";
import { chargeKey, pullId, tuple } from "./fold-delivery.ts";
import { disputeKey, type Hub, type RequiredCheck } from "./replay-delivery.ts";

export interface Settings {
  epochMs: number;
  names: Record<string, string>;
  stateMapping: { revision: number; committed: string[]; done: string[] };
  requiredChecks: readonly RequiredCheck[];
  verified: readonly {
    provider: string;
    accountId: string;
    chargeId: string;
  }[];
}
export interface Projection {
  trackerState: string | null;
  scope: {
    current: string | null;
    revisions: { event: string; effectiveMinute: number; required: string[] }[];
  };
  reviews: {
    history: string[];
    coveringCurrentHead: Record<string, string[] | null>;
  };
  reviewAttempts: Record<
    string,
    { attempts: number; confirmedMicros: number | null }
  >;
  charges: Record<
    string,
    { revision: number; minute: number; micros: number; reports: number }
  >;
  cost: {
    confirmedSubtotalMicros: number | null;
    reportedUnconfirmedMicros: number | null;
    incompleteReports: string[];
    totalMicros: number | null;
    perDeliveredUnitMicros: number | null;
  };
  merges: { pull: string; minute: number; before: string; after: string }[];
  checksAtMerge: Record<string, string | null>;
  acceptance: { coversCurrentScope: boolean; minute: number } | null;
  /** Epics whose current scope the hub accepted; not a Delivery Unit count. */
  acceptedEpics: number | null;
  /** Withheld until the unit function and its inputs exist. */
  deliveredUnits: number | null;
  commitmentToAcceptanceMinutes: number | null;
  refused: string[];
  disputed: string[];
}

interface Observed {
  p: string;
  binding: string;
  event_id: string;
  source: string;
  revision: number;
  occurred_ms: number | null;
  observed_ms: number;
  coverage: string;
  work_id: string | null;
  attempt_no: number | null;
  details: string;
}

/**
 * Each source event once, at its highest revision. An event whose highest
 * revision holds disputed content is absent until a higher revision arrives.
 */
function newest(db: Database, prefix: string) {
  const rows = db
    .query(`SELECT * FROM observation o WHERE event_id LIKE ? AND revision=(SELECT max(revision)
      FROM observation i WHERE i.p=o.p AND i.source=o.source AND i.event_id=o.event_id)
      ORDER BY p, source, event_id`)
    .all(`["${prefix}",%`) as Observed[];
  return rows.map((row) => {
    const d: unknown = JSON.parse(row.details);
    return { ...row, d: isRecord(d) ? d : {} };
  });
}

function latest(db: Database, prefix: string, off: ReadonlySet<string>) {
  return newest(db, prefix).filter(
    (row) =>
      !off.has(disputeKey(row.p, row.source, row.event_id, row.revision)),
  );
}

const disputedRow = (row: Observed, off: ReadonlySet<string>) =>
  off.has(disputeKey(row.p, row.source, row.event_id, row.revision));

const maxBySource = (rows: (Observed & { d: Record<string, unknown> })[]) => {
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const key = `${row.p}\0${row.source}`;
    const prior = latest.get(key);
    if (!prior || row.revision > prior.revision) latest.set(key, row);
  }
  return [...latest.values()];
};

const historySummary = (value: unknown) => {
  const list = Array.isArray(value) ? value.filter(isRecord) : [];
  return new Map(
    list.map((entry) => [String(entry.eventId), Number(entry.revision)]),
  );
};

/** Whether a complete history report omits a kept event or regresses it. */
function historyContradicts(
  coverage: (Observed & { d: Record<string, unknown> }) | undefined,
  kept: (Observed & { d: Record<string, unknown> })[],
  off: ReadonlySet<string>,
): boolean {
  if (!coverage) return true;
  if (disputedRow(coverage, off) || coverage.coverage !== "complete")
    return true;
  const reported = historySummary(coverage.d.events);
  for (const row of kept) {
    if (disputedRow(row, off)) return true;
    const eventId = String(row.d.eventId);
    const revision = reported.get(eventId);
    if (revision === undefined || revision < row.revision) return true;
  }
  return false;
}

// Code-unit order, never the runtime locale: replay output must be identical everywhere.
export const byCodeUnit = (a: string, b: string) =>
  a < b ? -1 : a > b ? 1 : 0;
const sorted = (values: Iterable<string>) =>
  [...new Set(values)].sort(byCodeUnit);
const byOccurrence = (a: Observed, b: Observed) =>
  Number(a.occurred_ms) - Number(b.occurred_ms);
const attemptOf = (row: Observed) => `${row.work_id}/${row.attempt_no}`;

type Latest = ReturnType<typeof latest>[number];
type Attempt = [string, number];

/** The pulls a scope revision requires, as `repo#number`. */
const pullList = (pulls: unknown) =>
  (Array.isArray(pulls) ? pulls : [])
    .filter(isRecord)
    .map((pull) =>
      pullId(String(pull.forgeId), String(pull.repo), Number(pull.prNumber)),
    )
    .sort(byCodeUnit);
const pullsOf = (row: { d: Record<string, unknown> } | undefined) =>
  pullList(row?.d.requiredPulls);

/** What every projection step shares: the hub, its settings and helpers. */
interface View {
  db: Database;
  epic: string;
  s: Settings;
  name(sha: unknown): string;
  minute(ms: number): number;
  off: ReadonlySet<string>;
  confirmed(works: string[]): number | null;
  confirmedBy(attempts: Attempt[], elsewhere: Attempt[]): number | null;
}

function viewOf({ db, epic, disputedKeys }: Hub, s: Settings): View {
  return {
    db,
    epic,
    s,
    off: disputedKeys,
    name: (sha) => s.names[String(sha)] ?? String(sha),
    minute: (ms) => Math.floor((ms - s.epochMs) / 60000),
    confirmed: (works) =>
      works.length
        ? one<number>(
            db,
            `SELECT CASE WHEN max(conflicted)=0 THEN sum(amount_micro) END FROM charge
          WHERE binding=? AND currency='USD' AND work_id IN (SELECT value FROM json_each(?))`,
            epic,
            JSON.stringify(works),
          )
        : null,
    // Only charges the attempts themselves reported count for them, so one
    // work's spend on another head is never added to this one. A charge an
    // attempt on another head also reported at its folded revision has no
    // single head, so the subtotal is withheld rather than counting it twice.
    confirmedBy: (attempts, elsewhere) =>
      attempts.length
        ? one<number>(
            db,
            `WITH heads AS (
              SELECT json_extract(value,'$[0]') AS work_id, json_extract(value,'$[1]') AS attempt_no, 1 AS own
              FROM json_each(?)
              UNION ALL
              SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), 0
              FROM json_each(?)),
            per AS (
              SELECT c.amount_micro, c.conflicted,
                sum(h.own=1) AS own, sum(h.own=0) AS other
              FROM charge c JOIN observation o
                ON json_extract(o.event_id,'$[0]')='charge'
                AND json_extract(o.event_id,'$[1]')=c.provider
                AND json_extract(o.event_id,'$[2]')=c.account_id
                AND json_extract(o.event_id,'$[3]')=c.charge_id
                AND o.revision=c.revision
              JOIN heads h ON h.work_id=o.work_id AND h.attempt_no=o.attempt_no
              WHERE c.binding=? AND c.currency='USD'
              GROUP BY c.binding, c.provider, c.account_id, c.charge_id)
          SELECT CASE WHEN max(conflicted)=0 AND max(other)=0 THEN sum(amount_micro) END
          FROM per WHERE own>0`,
            JSON.stringify(attempts),
            JSON.stringify(elsewhere),
            epic,
          )
        : null,
  };
}

function one<T>(db: Database, sql: string, ...args: (string | number)[]) {
  return (db.query(sql).values(...args)[0]?.[0] ?? null) as T | null;
}

export function project(hub: Hub, s: Settings): Projection {
  const view = viewOf(hub, s);
  const { db, epic, off } = view;
  const trackerState = one<string>(
    db,
    `SELECT source_state FROM source_item WHERE source_kind='issue' AND item=?`,
    epic,
  );
  // Revisions are monotonic only within one tracker source and item, so the
  // scope gate and history stay on this epic's own tracker rows.
  const trackerPartitions = new Set(
    (
      db
        .query(`SELECT p FROM source_item WHERE source_kind='issue' AND item=?`)
        .values(epic) as [string][]
    ).map(([p]) => p),
  );
  const ownTracker = (row: { p: string; binding: string }) =>
    row.binding === epic && trackerPartitions.has(row.p);
  const historyRows = newest(db, "history").filter(ownTracker);
  const history = historyRows.filter((row) => !disputedRow(row, off));
  const coverageRows = maxBySource(newest(db, "historycov").filter(ownTracker));
  // The newest tracker observation must list its whole history; a partial
  // slice can omit a later scope change and is not a smaller commitment.
  const known =
    coverageRows.length > 0 &&
    coverageRows.every((row) => !historyContradicts(row, historyRows, off));
  const scopes = history
    .filter((row) => row.d.eventKind === "scope")
    .sort(byOccurrence);
  const scopeDisputed = historyRows.some(
    (row) => row.d.eventKind === "scope" && disputedRow(row, off),
  );
  const current = known && !scopeDisputed ? scopes.at(-1) : undefined;
  const pulls = new Map(
    (
      db
        .query(
          `SELECT item, head_sha, repo FROM source_item WHERE source_kind='pull'`,
        )
        .values() as [string, string, string][]
    ).map(([item, head, repo]) => [item, { head, repo }]),
  );
  const checks = latest(db, "check", off).filter(
    (row) => row.d.checkId === "review",
  );
  const cost = costOf(view);
  const merges = mergesOf(view);
  const acceptance = current ? acceptanceOf(view, current) : null;
  const merged = new Set(merges.map((merge) => merge.pull));
  const accepted =
    acceptance?.coversCurrentScope &&
    pullsOf(current).every((pull) => merged.has(pull)) &&
    s.stateMapping.done.includes(String(trackerState));
  return {
    trackerState,
    scope: scopeOf(view, scopes, current),
    reviews: reviewsOf(view, checks, pulls, pullsOf(current), known),
    reviewAttempts: reviewAttemptsOf(view, checks),
    charges: chargesOf(view),
    // The unit function and its inputs are deferred, so no cost per unit.
    cost: { ...cost, perDeliveredUnitMicros: null },
    merges,
    checksAtMerge: checksAtMergeOf(view, pullsOf(current), pulls),
    acceptance: acceptance && {
      coversCurrentScope: acceptance.coversCurrentScope,
      minute: acceptance.minute,
    },
    acceptedEpics: accepted ? 1 : null,
    deliveredUnits: null,
    commitmentToAcceptanceMinutes: commitmentOf(s, history, acceptance),
    refused: sorted(hub.refused),
    disputed: sorted(hub.disputed),
  };
}

function scopeOf(
  view: View,
  scopes: Latest[],
  current: Latest | undefined,
): Projection["scope"] {
  return {
    current: current ? String(current.d.eventId) : null,
    revisions: scopes.map((row) => ({
      event: String(row.d.eventId),
      effectiveMinute: view.minute(Number(row.occurred_ms)),
      required: pullsOf(row),
    })),
  };
}

const ENDED = ["dismissed", "superseded"];

function reviewsOf(
  { db, name, off }: View,
  checks: Latest[],
  pulls: Map<string, { head: string; repo: string }>,
  required: string[],
  scopeKnown: boolean,
): Projection["reviews"] {
  const approvals = latest(db, "approval", off).filter(
    (row) => row.d.reviewedHeadSha || ENDED.includes(String(row.d.action)),
  );
  const approvalRows = newest(db, "approval");
  const coverageRows = newest(db, "approvalcov");
  // A review that a later event dismissed or superseded is history, not cover.
  const effective = (row: Latest) =>
    row.d.action === "approved" &&
    !approvals.some(
      (end) =>
        end.binding === row.binding &&
        ENDED.includes(String(end.d.action)) &&
        end.d.reviewId === row.d.reviewId &&
        Number(end.occurred_ms) >= Number(row.occurred_ms),
    );
  // The newest approval report must account for every kept event. A partial
  // report, a contradiction, or a complete report that omits or regresses a
  // kept event withholds forge approval attribution until a read settles it.
  const lifecycleKnown = (pull: string) => {
    const kept = approvalRows.filter((row) => row.binding === pull);
    const coverage = maxBySource(
      coverageRows.filter((row) => row.binding === pull),
    );
    if (coverage.length === 0) return kept.length === 0;
    return coverage.every((row) => !historyContradicts(row, kept, off));
  };
  // A host check names no pull, so it binds to a pull only through the head
  // it checked, and only when exactly one pull has that head. A forge
  // approval binds to the pull it was posted on, independent of its head's
  // uniqueness. An unknown head or incomplete approval lifecycle withholds
  // the attribution that needs it.
  const covering = (pull: string) => {
    const head = pulls.get(pull)?.head;
    if (head === undefined) return null;
    const sharing = [...pulls.values()].filter((p) => p.head === head).length;
    const lifecycle = approvals.filter(
      (row) =>
        row.binding === pull &&
        (row.d.action === "approved" || ENDED.includes(String(row.d.action))),
    );
    return sorted([
      ...(sharing === 1
        ? checks
            .filter(
              (row) => row.d.outcome === "passed" && row.d.headSha === head,
            )
            .map(attemptOf)
        : []),
      ...(lifecycleKnown(pull)
        ? lifecycle
            .filter((row) => effective(row) && row.d.reviewedHeadSha === head)
            .map((row) => `forge ${row.d.eventId}`)
        : []),
    ]);
  };
  return {
    history: sorted([
      ...checks.map(
        (row) =>
          `check ${attemptOf(row)} at ${name(row.d.headSha)}: ${row.d.outcome}`,
      ),
      ...approvals
        .filter((row) => row.d.reviewedHeadSha)
        .map(
          (row) =>
            `forge ${row.d.eventId} at ${name(row.d.reviewedHeadSha)}: ${row.d.action}`,
        ),
    ]),
    coveringCurrentHead: Object.fromEntries(
      required.map((pull) => [pull, scopeKnown ? covering(pull) : null]),
    ),
  };
}

function reviewAttemptsOf(
  { name, confirmedBy }: View,
  checks: Latest[],
): Projection["reviewAttempts"] {
  const reviewAttempts: Projection["reviewAttempts"] = {};
  const attemptsAt = (keep: (head: string) => boolean) => [
    ...new Map(
      checks
        .filter((row) => keep(name(row.d.headSha)))
        .map((row): [string, Attempt] => [
          attemptOf(row),
          [String(row.work_id), Number(row.attempt_no)],
        ]),
    ).values(),
  ];
  for (const head of sorted(checks.map((row) => name(row.d.headSha)))) {
    const attempts = attemptsAt((other) => other === head);
    reviewAttempts[head] = {
      attempts: attempts.length,
      confirmedMicros: confirmedBy(
        attempts,
        attemptsAt((other) => other !== head),
      ),
    };
  }
  return reviewAttempts;
}

function chargesOf({ db, epic, minute }: View): Projection["charges"] {
  const charges: Projection["charges"] = {};
  // Reports stay in history per reporter and revision; the charge counts once.
  for (const [provider, account, id, revision, occurred, micros, reports] of db
    .query(`SELECT provider, account_id, charge_id, revision, occurred_ms, amount_micro,
        (SELECT count(*) FROM observation o
         WHERE json_extract(o.event_id,'$[0]')='charge' AND json_extract(o.event_id,'$[1]')=c.provider
           AND json_extract(o.event_id,'$[2]')=c.account_id AND json_extract(o.event_id,'$[3]')=c.charge_id)
      FROM charge c WHERE binding=? ORDER BY provider, account_id, charge_id`)
    .values(epic) as [string, string, string, number, number, number, number][])
    charges[`${provider}/${account}/${id}`] = {
      revision,
      minute: minute(occurred),
      micros,
      reports,
    };
  return charges;
}

function mergesOf({ db, name, minute, off }: View): Projection["merges"] {
  return latest(db, "landed", off)
    .sort(byOccurrence)
    .map((row) => ({
      pull: row.binding,
      minute: minute(Number(row.occurred_ms)),
      before: name(row.d.beforeSha),
      after: name(row.d.afterSha),
    }));
}

/**
 * Each required check's last status seen for the merged head by the time of
 * the merge. The merge passed only when every required check did.
 */
interface CiRow {
  p: string;
  source: string;
  event: string;
  revision: number;
  binding: string;
  head: string;
  status: string | null;
  observed: number;
  provider: string;
  run: string;
  name: string;
  attempt: string;
}

function ciRowsOf(db: Database): CiRow[] {
  return (
    db
      .query(`SELECT p, source, event_id, revision, binding,
        json_extract(details,'$.headSha'), json_extract(details,'$.status'), observed_ms,
        json_extract(event_id,'$[0]'), json_extract(event_id,'$[1]'),
        json_extract(event_id,'$[2]'), json_extract(event_id,'$[3]')
      FROM observation WHERE source LIKE '["ci",%' AND json_array_length(event_id)=6
        ORDER BY observed_ms, revision`)
      .values() as [
      string,
      string,
      string,
      number,
      string,
      string,
      string,
      number,
      string,
      string,
      string,
      string,
    ][]
  ).map(
    ([
      p,
      source,
      event,
      revision,
      binding,
      head,
      status,
      observed,
      provider,
      run,
      name,
      attempt,
    ]): CiRow => ({
      p,
      source,
      event,
      revision,
      binding,
      head,
      status,
      observed,
      provider,
      run,
      name,
      attempt,
    }),
  );
}

/**
 * The check runs a merge can be credited with. A check observation carries no
 * transition time (occurred_ms is null), so only a status already observed
 * when the merge landed counts; a later observation, even of an earlier run,
 * is not evidence the merge had. Within one check identity (source instance,
 * provider, run, attempt and name) the highest revision wins even if it was
 * observed earlier, and only then is its head compared: a correction that
 * moves a run to another head takes it off the merged head.
 */
function ciAtMerge(
  ci: CiRow[],
  repo: string,
  merge: { at: number; head: string },
): CiRow[] {
  const identities = new Map<string, CiRow[]>();
  for (const row of ci) {
    if (row.binding !== repo || row.observed > merge.at) continue;
    const key = JSON.stringify([
      row.p,
      row.source,
      row.provider,
      row.run,
      row.name,
      row.attempt,
    ]);
    const prior = identities.get(key);
    if (!prior || row.revision > (prior[0]?.revision ?? 0)) {
      identities.set(key, [row]);
    } else if (row.revision === prior[0]?.revision) {
      prior.push(row);
    }
  }
  const current: CiRow[] = [];
  for (const reports of identities.values()) {
    const onHead = reports.find((row) => row.head === merge.head);
    if (!onHead) continue;
    // The query orders reports by time. Count a dispute at the latest
    // observation of its highest revision and only for the heads it names.
    const last = reports.at(-1) ?? onHead;
    current.push(
      reports.length === 1
        ? onHead
        : { ...onHead, observed: last.observed, status: null },
    );
  }
  return current;
}

/**
 * One required check's status at the merge, or undefined when its own source
 * and provider did not report it, another source reports the same name, or
 * its newest run is disputed. A disputed highest revision withholds that
 * check instead of falling back to a lower revision.
 */
function requiredStatusOf(
  current: CiRow[],
  check: RequiredCheck,
): string | undefined {
  const found = current.filter((row) => row.name === check.checkName);
  // A different source instance or provider reporting the same name is
  // another check, not this required check's identity; a report from it
  // alone is not this check's status.
  const bound = (row: CiRow) =>
    row.source === tuple("ci", check.sourceInstanceId, row.binding) &&
    row.provider === check.provider;
  if (found.length === 0 || !found.every(bound)) return undefined;
  const winner = found
    .sort((a, b) => a.observed - b.observed || a.revision - b.revision)
    .at(-1);
  return winner?.status ?? undefined;
}

function checksAtMergeOf(
  { db, s, off }: View,
  required: string[],
  pulls: Map<string, { head: string; repo: string }>,
): Projection["checksAtMerge"] {
  const landed = new Map(
    latest(db, "landed", off).map((row) => [
      row.binding,
      { at: Number(row.occurred_ms), head: String(row.d.headSha) },
    ]),
  );
  const ci = ciRowsOf(db);
  const checksAtMerge: Projection["checksAtMerge"] = {};
  for (const pull of required) {
    const merge = landed.get(pull);
    const info = pulls.get(pull);
    checksAtMerge[pull] = null;
    if (!merge || !info || s.requiredChecks.length === 0) continue;
    const current = ciAtMerge(ci, info.repo, merge);
    const last = s.requiredChecks.map((check) =>
      requiredStatusOf(current, check),
    );
    if (last.some((status) => status === undefined)) continue;
    checksAtMerge[pull] = last.every((status) => status === "passed")
      ? "passed"
      : (last.find((status) => status !== "passed") ?? null);
  }
  return checksAtMerge;
}

function commitmentOf(
  s: Settings,
  history: Latest[],
  acceptance: ReturnType<typeof acceptanceOf>,
): number | null {
  // First entry needs complete history; a later partial list cannot prove it.
  const entries = history
    .filter(
      (row) =>
        row.d.eventKind === "workflow" &&
        row.coverage === "complete" &&
        s.stateMapping.committed.includes(String(row.d.state)),
    )
    .map((row) => Number(row.occurred_ms));
  const first = entries.length ? Math.min(...entries) : null;
  const accepted = acceptance?.coversCurrentScope
    ? acceptance.completedAtMs
    : null;
  return first !== null && accepted !== null
    ? (accepted - first) / 60000
    : null;
}

function workOfKind(db: Database, epic: string, kind: string): string[] {
  return (
    db
      .query(
        `SELECT work_id FROM work_order WHERE target=? AND json_extract(eligibility,'$.kind')=? ORDER BY work_id`,
      )
      .values(epic, kind) as [string][]
  ).map(([work]) => work);
}

/** An attempt is billed only by a complete run report that names its charges. */
function incompleteReportsOf(
  { db, off }: View,
  reviewWork: string[],
  reported: Latest[],
): string[] {
  const launched = db
    .query(
      `SELECT work_id, attempt_no FROM attempt WHERE work_id IN (SELECT value FROM json_each(?))`,
    )
    .values(JSON.stringify(reviewWork)) as [string, number][];
  const results = latest(db, "result", off);
  const of = (work: string, attempt: number) => (row: Observed) =>
    row.work_id === work && row.attempt_no === attempt;
  return sorted(
    launched
      .filter(
        ([work, attempt]) =>
          !results.some(
            (r) => of(work, attempt)(r) && r.coverage === "complete",
          ) || !reported.some(of(work, attempt)),
      )
      .map(([work, attempt]) => `${work}/${attempt}`),
  );
}

/** Unverified claims by charge; reporters that disagree on one leave it unknown. */
function unverifiedClaims(s: Settings, reported: Latest[]) {
  const verified = new Set(s.verified.map(chargeKey));
  const claims = new Map<string, Set<number>>();
  for (const row of reported) {
    const key = chargeKey({
      provider: String(row.d.provider),
      accountId: String(row.d.accountId),
      chargeId: String(row.d.chargeId),
    });
    if (verified.has(key)) continue;
    claims.set(
      key,
      (claims.get(key) ?? new Set()).add(Number(row.d.amountMicros)),
    );
  }
  return [...claims.values()].map((set) => [...set]);
}

function reportedUnconfirmedOf(s: Settings, reported: Latest[]): number | null {
  const amounts = unverifiedClaims(s, reported);
  return amounts.every((set) => set.length === 1)
    ? amounts.reduce((sum, [amount = 0]) => sum + amount, 0)
    : null;
}

function costOf(
  view: View,
): Omit<Projection["cost"], "perDeliveredUnitMicros"> {
  const { db, s, epic, confirmed, off } = view;
  const reviewWork = workOfKind(db, epic, "review");
  const reported = latest(db, "charge", off);
  const incompleteReports = incompleteReportsOf(view, reviewWork, reported);
  const reportedUnconfirmedMicros = reportedUnconfirmedOf(s, reported);
  const confirmedSubtotalMicros = confirmed(reviewWork);
  const reviewReported = reported.filter(
    (row) => row.work_id !== null && reviewWork.includes(row.work_id),
  );
  return {
    confirmedSubtotalMicros,
    reportedUnconfirmedMicros,
    incompleteReports,
    // A zero sum is not proof that every claim is verified: a total needs
    // no unverified claim at all, whatever its amount. The confirmed
    // subtotal covers review work, so claims of other work do not veto it.
    totalMicros:
      incompleteReports.length === 0 &&
      unverifiedClaims(s, reviewReported).length === 0
        ? confirmedSubtotalMicros
        : null,
  };
}

/**
 * A completed acceptance task is not a verdict: the hub's own published and
 * settled `accepted` record for the same evidence revision is.
 */
function acceptanceOf(
  { db, epic, minute, off }: View,
  current: { d: Record<string, unknown>; revision: number } | undefined,
) {
  const done = latest(db, "result", off).filter(
    (row) => row.d.outcome === "completed" && row.work_id !== null,
  );
  const accepts = new Set(workOfKind(db, epic, "accept"));
  const settled = (row: Latest) => {
    const [disposition, settledAtMs] =
      db
        .query(
          `SELECT json_extract(body,'$.disposition'), json_extract(body,'$.settledAtMs')
            FROM event_record
            WHERE p='work' AND family='${EVENT_FAMILIES["published-verdict"].name}' AND entity=? AND revision=?`,
        )
        .values(String(row.work_id), Number(row.d.evidenceRevision))[0] ?? [];
    return disposition === "accepted" && typeof settledAtMs === "number"
      ? settledAtMs
      : null;
  };
  const verdict = done
    .map((row) => ({ row, settledAtMs: settled(row) }))
    .filter(
      (entry) =>
        entry.settledAtMs !== null && accepts.has(String(entry.row.work_id)),
    )
    // The latest settlement is the verdict in force, whichever task completed last.
    .sort(
      (a, b) =>
        Number(a.settledAtMs) - Number(b.settledAtMs) ||
        Number(a.row.occurred_ms) - Number(b.row.occurred_ms),
    )
    .at(-1);
  if (!verdict) return null;
  const settledAtMs = verdict.settledAtMs as number;
  // The verdict names the evidence revision it saw; the hub's own offer
  // record says which scope revision, criteria digest and pulls it carried.
  const [scope, revision, criteriaDigest, requiredPulls] =
    db
      .query(`SELECT json_extract(body,'$.scope'), json_extract(body,'$.revision'),
        json_extract(body,'$.criteriaDigest'), json_extract(body,'$.requiredPulls')
        FROM event_record
        WHERE p='work' AND family='${EVENT_FAMILIES["offered-scope"].name}' AND entity=? AND revision=?`)
      .values(
        String(verdict.row.work_id),
        Number(verdict.row.d.evidenceRevision),
      )[0] ?? [];
  const offered =
    typeof requiredPulls === "string"
      ? JSON.parse(requiredPulls)
      : requiredPulls;
  return {
    coversCurrentScope:
      current !== undefined &&
      scope === current.d.eventId &&
      revision === current.revision &&
      criteriaDigest === current.d.criteriaDigest &&
      JSON.stringify(pullList(offered)) === JSON.stringify(pullsOf(current)),
    minute: minute(settledAtMs),
    completedAtMs: settledAtMs,
  };
}
